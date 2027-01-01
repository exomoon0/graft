// Packaged extension Connections page: compact searchable list grouped by profile + one detail
// pane with operations, access by principal, Patches/Watchers, read-only verify, and explicit
// scoped revoke. Zero decorative cards, zero gradients, zero password/cookie/token displays,
// zero success-by-cookie-presence. DOM nodes are built exclusively with textContent.

interface ConnectionOperationView {
  id: string;
  effect: string;
  grantedTo?: string[];
}

interface ConnectionPatchView {
  slug: string;
  title?: string;
}

interface ConnectionWatcherView {
  id: string;
  title: string;
  enabled: boolean;
}

interface ConnectionView {
  id: string;
  site: string;
  origin: string;
  profile: string;
  account?: string;
  state: "confirmed" | "stale" | "unknown" | "signed_out";
  verifiedAt?: string;
  staleReason?: string;
  operations: ConnectionOperationView[];
  patches: ConnectionPatchView[];
  watchers: ConnectionWatcherView[];
  principals: string[];
  grantIds: string[];
}

interface ConnectionsMessageReply {
  ok?: boolean;
  connections?: ConnectionView[];
  reason?: string;
  revoked?: number;
  error?: string;
}

let allConnections: ConnectionView[] = [];
let selectedId = "";
let deniedBanner = "";
let actionNotice = "";
let actionError = "";

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function send(message: Record<string, unknown>): Promise<ConnectionsMessageReply | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        const error = chrome.runtime.lastError;
        resolve(error ? undefined : (reply as ConnectionsMessageReply | undefined));
      });
    } catch {
      resolve(undefined);
    }
  });
}

function statusText(state: ConnectionView["state"]): string {
  if (state === "confirmed") return "confirmed";
  if (state === "stale") return "stale";
  if (state === "signed_out") return "signed out";
  return "unknown";
}

function checkedLabel(iso?: string): string {
  if (!iso) return "not checked";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown time";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return "checked just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `checked ${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `checked ${hr}h ago`;
  return `checked ${Math.floor(hr / 24)}d ago`;
}

function filtered(): ConnectionView[] {
  const q = (byId<HTMLInputElement>("filter-q")?.value ?? "").trim().toLowerCase();
  const st = byId<HTMLSelectElement>("filter-state")?.value ?? "";
  return allConnections.filter((entry) => {
    if (st && entry.state !== st) return false;
    if (!q) return true;
    const hay = [
      entry.profile,
      entry.site,
      entry.origin,
      entry.account ?? "",
      entry.state,
      ...entry.principals,
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

function emptyBlock(title: string, fallback: string): HTMLDivElement {
  const empty = el("div", undefined, "empty");
  empty.append(
    el("strong", deniedBanner ? "Access denied" : title),
    document.createTextNode(deniedBanner || fallback),
  );
  return empty;
}

function groupByProfile(rows: ConnectionView[]): Array<[string, ConnectionView[]]> {
  const groups = new Map<string, ConnectionView[]>();
  for (const row of rows) {
    const key = row.profile || "default";
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function listRowButton(c: ConnectionView): HTMLButtonElement {
  const btn = el("button", undefined, "row-btn");
  btn.type = "button";
  btn.setAttribute("aria-current", c.id === selectedId ? "true" : "false");
  btn.append(
    el("span", c.origin || c.site, "row-site"),
    el("span", statusText(c.state), `status status-${c.state}`),
    el("span", c.account || "unverified account", "row-sub"),
    el("span", checkedLabel(c.verifiedAt), "checked"),
  );
  btn.addEventListener("click", () => {
    selectedId = c.id;
    actionNotice = "";
    actionError = "";
    byId("workspace")?.classList.add("has-selection");
    render();
  });
  return btn;
}

function renderList(rows: ConnectionView[]): void {
  const host = byId("list");
  const count = byId("count");
  if (!host || !count) return;
  host.replaceChildren();
  count.textContent = rows.length === 1 ? "1 connection" : `${rows.length} connections`;
  if (!rows.length) {
    host.append(
      emptyBlock(
        "No connections found",
        "Verified sites and scoped read grants appear here grouped by profile.",
      ),
    );
    return;
  }
  for (const [profile, entries] of groupByProfile(rows)) {
    host.append(el("div", `Profile · ${profile}`, "group-header"));
    for (const c of entries) host.append(listRowButton(c));
  }
}

function renderSection<T>(
  title: string,
  items: T[],
  buildRow: (item: T) => HTMLLIElement,
  emptyText: string,
): HTMLElement {
  const sec = el("section", undefined, "section");
  sec.append(el("h2", title));
  if (!items.length) {
    sec.append(el("div", emptyText, "muted"));
    return sec;
  }
  const ul = el("ul", undefined, "plain-list");
  for (const item of items) ul.append(buildRow(item));
  sec.append(ul);
  return sec;
}

async function revokeScoped(payload: Record<string, unknown>, label: string): Promise<void> {
  actionError = "";
  actionNotice = "";
  const reply = await send({ kind: "graft.connections.revoke", ...payload });
  if (reply?.error) {
    actionError = reply.error;
    render();
    return;
  }
  actionNotice = `Revoked ${reply?.revoked ?? 0} grant(s): ${label}.`;
  await refresh();
}

function detailBackButton(): HTMLButtonElement {
  const back = el("button", "Back to list", "act back-btn");
  back.type = "button";
  back.addEventListener("click", () => {
    selectedId = "";
    byId("workspace")?.classList.remove("has-selection");
    render();
  });
  return back;
}

function detailBanners(selected: ConnectionView): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (selected.state === "stale") {
    out.push(
      el(
        "div",
        `Stale verification: ${selected.staleReason ?? "re-verify before relying on this account."}`,
        "banner",
      ),
    );
  } else if (selected.state === "signed_out") {
    out.push(
      el(
        "div",
        "Signed out on last check. Cookie presence alone never marks a connection confirmed.",
        "banner",
      ),
    );
  } else if (selected.state === "unknown") {
    out.push(
      el(
        "div",
        `Unconfirmed state: ${selected.staleReason ?? "no verified signed-in account yet."}`,
        "banner",
      ),
    );
  }
  if (actionNotice) out.push(el("div", actionNotice, "banner"));
  if (actionError) out.push(el("div", actionError, "banner"));
  return out;
}

function detailMeta(selected: ConnectionView): HTMLDListElement {
  const meta = el("dl", undefined, "detail-meta");
  const checked = selected.verifiedAt
    ? `${checkedLabel(selected.verifiedAt)} (${selected.verifiedAt})`
    : "never verified";
  meta.append(
    el("dt", "Profile"),
    el("dd", selected.profile),
    el("dt", "Site"),
    el("dd", selected.site),
    el("dt", "Account"),
    el("dd", selected.account || "unverified"),
    el("dt", "Checked"),
    el("dd", checked),
  );
  return meta;
}

function verifyButton(selected: ConnectionView): HTMLButtonElement {
  const btn = el("button", "Verify (read-only)", "act verify");
  btn.type = "button";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    actionError = "";
    actionNotice = `Checking ${selected.origin} (${selected.profile}) read-only…`;
    render();
    const reply = await send({
      kind: "graft.connections.check",
      site: selected.origin,
      profile: selected.profile,
    });
    if (reply?.error) {
      actionNotice = "";
      actionError = reply.error;
      render();
      return;
    }
    actionNotice = reply?.reason ?? "Check finished.";
    await refresh();
  });
  return btn;
}

function renderOperationRow(selected: ConnectionView, op: ConnectionOperationView): HTMLLIElement {
  const li = el("li");
  li.append(el("span", `${op.id} (${op.effect})`, "grow"));
  const holders = op.grantedTo ?? [];
  if (holders.length) li.append(el("span", holders.join(", "), "muted"));
  for (const principal of holders) {
    const b = el("button", `Revoke ${principal}`, "act revoke");
    b.type = "button";
    b.addEventListener("click", () => {
      void revokeScoped(
        { principal, site: selected.site, operation: op.id },
        `${principal} on ${op.id}`,
      );
    });
    li.append(b);
  }
  return li;
}

function renderPrincipalRow(selected: ConnectionView, principal: string): HTMLLIElement {
  const li = el("li");
  li.append(el("span", principal, "grow"));
  const b = el("button", "Revoke scoped access", "act revoke");
  b.type = "button";
  b.addEventListener("click", () => {
    void revokeScoped({ principal, site: selected.site }, `${principal} on ${selected.site}`);
  });
  li.append(b);
  return li;
}

function renderDetail(rows: ConnectionView[]): void {
  const pane = byId("detail");
  if (!pane) return;
  pane.replaceChildren(detailBackButton());
  const selected = rows.find((c) => c.id === selectedId) ?? null;
  if (!selected) {
    pane.append(
      emptyBlock(
        "Select a connection",
        "Pick a site from the list to inspect operations, principal access, Patches, Watchers, and scoped revoke controls.",
      ),
    );
    return;
  }
  const head = el("div", undefined, "detail-head");
  head.append(
    el("h2", selected.origin || selected.site, "detail-title"),
    el("span", statusText(selected.state), `status status-${selected.state}`),
  );
  const actions = el("div", undefined, "actions");
  actions.append(verifyButton(selected));
  pane.append(head, ...detailBanners(selected), detailMeta(selected), actions);
  pane.append(
    renderSection(
      "Operations",
      selected.operations,
      (op) => renderOperationRow(selected, op),
      "No operations recorded for this site.",
    ),
    renderSection(
      "Access by principal",
      selected.principals,
      (p) => renderPrincipalRow(selected, p),
      "No principals currently hold live read access.",
    ),
    renderSection(
      "Patches",
      selected.patches,
      (patch) => {
        const li = el("li");
        li.append(el("span", patch.title ? `${patch.title} (${patch.slug})` : patch.slug, "grow"));
        return li;
      },
      "No Patches linked to this site.",
    ),
    renderSection(
      "Watchers",
      selected.watchers,
      (w) => {
        const li = el("li");
        li.append(
          el("span", w.title, "grow"),
          el("span", w.enabled ? "active" : "paused", "muted"),
        );
        return li;
      },
      "No Watchers linked to this site.",
    ),
  );
}

function render(): void {
  const rows = filtered();
  const firstId = rows[0]?.id ?? "";
  if (!selectedId && firstId && window.innerWidth > 680) selectedId = firstId;
  if (selectedId && !rows.some((r) => r.id === selectedId)) {
    selectedId = window.innerWidth > 680 ? firstId : "";
  }
  byId("workspace")?.classList.toggle("has-selection", Boolean(selectedId));
  renderList(rows);
  renderDetail(rows);
}

async function refresh(): Promise<void> {
  const reply = await send({ kind: "graft.connections.list" });
  if (!reply || reply.error) {
    deniedBanner = reply?.error ?? "Open the Connections page from Graft CLI or daemon.";
    allConnections = [];
    render();
    return;
  }
  deniedBanner = "";
  allConnections = Array.isArray(reply.connections) ? reply.connections : [];
  render();
}

byId("filter-q")?.addEventListener("input", render);
byId("filter-state")?.addEventListener("change", render);
void refresh();
