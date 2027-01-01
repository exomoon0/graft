// The compact hand-off popup: durable pending count, safe origin, agent/task and plain reason,
// with explicit Open tab / Resume / Dismiss controls. Every action happens only after the user's
// click; opening the popup never answers a hand-off and notification clicks never approve one.
interface HandoffRow {
  id: string;
  tabId: number;
  startedAt: number;
  expiresAt: number;
  origin: string;
  site: string;
  agent: string;
  reason: string;
  message: string;
  kind?: string;
  actionLabel?: string;
  choices?: string[];
}

interface Reply {
  ok?: boolean;
  code?: string;
}

const INBOX_KEY = "graft-handoff-pending";

function send(message: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        const error = chrome.runtime.lastError;
        resolve(error ? undefined : reply);
      });
    } catch {
      resolve(undefined);
    }
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function rowView(
  row: HandoffRow,
  reload: () => Promise<void>,
  setStatus: (text: string) => void,
): HTMLLIElement {
  const item = el("li");
  const site = row.site || row.origin.replace(/^https?:\/\//, "") || "This page";
  item.append(el("div", "origin", site));
  item.append(el("div", "agent", row.agent || "Agent"));
  item.append(el("p", "reason", row.reason || "Agent needs you"));
  if (row.message && row.message !== row.reason) item.append(el("p", "message", row.message));
  const actions = el("div", "actions");
  const button = (label: string, kind: string, primary = false): HTMLButtonElement => {
    const node = el("button", primary ? "primary" : undefined, label);
    node.type = "button";
    node.addEventListener("click", async () => {
      for (const other of item.querySelectorAll("button")) other.disabled = true;
      const reply = (await send({ kind, id: row.id })) as Reply | undefined;
      if (reply && reply.ok) {
        await reload();
        return;
      }
      setStatus(
        reply?.code
          ? `Could not ${label.toLowerCase()} (${reply.code}).`
          : "That hand-off is no longer waiting.",
      );
      await reload();
    });
    return node;
  };
  actions.append(
    button("Open tab", "graft.handoff.open"),
    button("Resume", "graft.handoff.resume", true),
    button("Dismiss", "graft.handoff.dismiss"),
  );
  item.append(actions);
  return item;
}

async function refresh(): Promise<void> {
  const root = document.getElementById("root");
  if (!root) return;
  const reply = await send({ kind: "graft.handoff.list" });
  const rows = Array.isArray(reply) ? (reply as HandoffRow[]) : [];
  root.replaceChildren();
  const header = el("header");
  header.append(el("h1", undefined, rows.length ? "Graft needs you" : "Graft"));
  if (rows.length) header.append(el("span", "count", `${rows.length} waiting`));
  const connectionsBtn = el("button", undefined, "Connections");
  connectionsBtn.type = "button";
  connectionsBtn.addEventListener("click", () => {
    chrome.tabs?.create?.({ url: chrome.runtime.getURL("connections.html") });
  });
  header.append(connectionsBtn);
  root.append(header);
  if (!rows.length) {
    root.append(el("p", "empty", "Nothing is waiting on you."));
    return;
  }
  const status = el("p", "status");
  const list = el("ul");
  for (const row of rows)
    list.append(
      rowView(row, refresh, (text) => {
        status.textContent = text;
      }),
    );
  root.append(list, status);
}

void refresh();
chrome.storage?.onChanged?.addListener?.((changes, area) => {
  if (area === "local" && changes[INBOX_KEY]) void refresh();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
