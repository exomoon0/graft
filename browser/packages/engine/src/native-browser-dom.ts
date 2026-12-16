import { evalIsolated, resolveNodeIsolated } from "./cdp/isolated-world.js";
import { send } from "./cdp/send.js";
import { BrowserActionError, InputNotAppliedError } from "./native-browser-common.js";
import { humanType, paceKey } from "./native-browser-human-input.js";

/** What a filled field holds now: the readback a fill or paste rests on. */
export function readFieldValue(
  debuggee: chrome.debugger.Debuggee,
  backendNodeId: number,
): Promise<string | undefined> {
  return onNode<string>(debuggee, backendNodeId, function (this: HTMLElement) {
    if (this.tagName === "SELECT") {
      const select = this as unknown as HTMLSelectElement;
      return select.selectedOptions[0]?.text ?? select.value;
    }
    const field = this as unknown as HTMLInputElement;
    return typeof field.value === "string" ? field.value : (this.textContent ?? "").trim();
  }).catch(() => undefined);
}

export async function onNode<T>(
  debuggee: chrome.debugger.Debuggee,
  backendNodeId: number,
  fn: (...args: never[]) => unknown,
  args: unknown[] = [],
): Promise<T> {
  const resolved = (await resolveNodeIsolated(
    debuggee,
    { backendNodeId },
    { label: "onNode" },
  )) as {
    object?: { objectId?: string };
  };
  const objectId = resolved.object?.objectId;
  if (!objectId) throw new Error("STALE_REF");
  try {
    const result = (await send(
      debuggee,
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: fn.toString(),
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
      },
      { label: "onNode", ms: 5_000 },
    )) as { result?: { value?: T }; exceptionDetails?: unknown };
    if (result.exceptionDetails) throw new Error("STALE_REF");
    return result.result?.value as T;
  } finally {
    await send(debuggee, "Runtime.releaseObject", { objectId }, { label: "onNode" }).catch(
      () => undefined,
    );
  }
}

export function nodeState(this: HTMLElement): {
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  file: boolean;
  textEntry: boolean;
  disabled: boolean;
  readonly: boolean;
  ariaReadonly: boolean;
  contentEditable: boolean | undefined;
} {
  const box = this.getBoundingClientRect();
  const style = getComputedStyle(this);
  const disabled = this.matches(":disabled");
  const readonly = this.matches("[readonly]");
  const ariaReadonly = this.getAttribute("aria-readonly") === "true";
  const explicitEditable = this.getAttribute("contenteditable");
  const contentEditable =
    this.isContentEditable || explicitEditable === null
      ? this.isContentEditable
      : explicitEditable === "false"
        ? false
        : this.isContentEditable;
  return {
    visible:
      this.isConnected &&
      box.width > 0 &&
      box.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none",
    // aria-disabled is a hint the state still prints. Only a native disabled control or an
    // inert subtree refuses the click.
    enabled: !disabled && !this.closest("[inert]"),
    editable:
      this.matches("input:not([readonly]),textarea:not([readonly]),select") ||
      this.isContentEditable,
    file: this.matches('input[type="file"]'),
    // Where typed text goes: the only fills that are hit-tested for a cover. A select (or a
    // checkbox) takes its value directly and is never refused for one.
    textEntry:
      this.matches(
        "textarea,input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=hidden])",
      ) || this.isContentEditable,
    disabled,
    readonly,
    ariaReadonly,
    contentEditable,
  };
}

export async function visibleNodes(
  debuggee: chrome.debugger.Debuggee,
  ids: number[],
): Promise<number[]> {
  if (ids.length > 100) throw new Error("AMBIGUOUS_TARGET");
  const result: number[] = [];
  for (const id of ids.slice(0, 100)) {
    const state = await onNode<{ visible: boolean }>(debuggee, id, nodeState).catch(
      () => undefined,
    );
    if (state?.visible) result.push(id);
  }
  return result;
}

export async function scopedBackendIds(
  debuggee: chrome.debugger.Debuggee,
  selector: string,
): Promise<Set<number>> {
  const ids = await queryNodes(debuggee, { by: "css", value: selector });
  if (ids.length !== 1) throw new Error(ids.length ? "AMBIGUOUS_TARGET" : "TARGET_NOT_FOUND");
  return subtreeBackendIds(debuggee, { backendNodeId: ids[0] as number }, "scopedBackendIds");
}

interface DomNode {
  backendNodeId?: number;
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

/** Backend node ids of a node and everything under it, shadow roots (closed ones too) included. */
export async function subtreeBackendIds(
  debuggee: chrome.debugger.Debuggee,
  target: { backendNodeId: number } | { objectId: string },
  label = "subtreeBackendIds",
): Promise<Set<number>> {
  const result = (await send(
    debuggee,
    "DOM.describeNode",
    { ...target, depth: -1, pierce: true },
    { label },
  )) as { node?: DomNode };
  const selected = new Set<number>();
  const pending: DomNode[] = result.node ? [result.node] : [];
  while (pending.length) {
    const node = pending.pop();
    if (!node) continue;
    if (node.backendNodeId !== undefined) selected.add(node.backendNodeId);
    pending.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
    if (node.contentDocument) pending.push(node.contentDocument);
  }
  return selected;
}

interface Query {
  by: string;
  value: string;
  exact?: boolean | undefined;
  scope?: string | undefined;
}
export async function queryNodes(
  debuggee: chrome.debugger.Debuggee,
  query: Query,
  contextId?: number,
): Promise<number[]> {
  const group = `graft-query-${crypto.randomUUID()}`;
  try {
    const evaluated = (await evalIsolated(
      debuggee,
      {
        expression: `(${findElements.toString()})(${JSON.stringify(query)})`,
        objectGroup: group,
        ...(contextId !== undefined ? { contextId } : {}),
      },
      { label: "queryNodes", ms: 5_000 },
    )) as { result?: { objectId?: string }; exceptionDetails?: unknown };
    if (evaluated.exceptionDetails) throw new Error("INVALID_TARGET");
    if (!evaluated.result?.objectId) return [];
    return await backendIds(debuggee, evaluated.result.objectId);
  } finally {
    await send(
      debuggee,
      "Runtime.releaseObjectGroup",
      { objectGroup: group },
      { label: "queryNodes" },
    ).catch(() => undefined);
  }
}
async function backendIds(debuggee: chrome.debugger.Debuggee, objectId: string) {
  const properties = (await send(
    debuggee,
    "Runtime.getProperties",
    {
      objectId,
      ownProperties: true,
    },
    { label: "backendIds" },
  )) as { result?: { name: string; value?: { objectId?: string } }[] };
  const ids: number[] = [];
  for (const property of properties.result ?? []) {
    if (!/^\d+$/.test(property.name) || !property.value?.objectId) continue;
    const described = (await send(
      debuggee,
      "DOM.describeNode",
      { objectId: property.value.objectId },
      { label: "backendIds" },
    )) as { node?: { backendNodeId?: number } };
    if (described.node?.backendNodeId !== undefined) ids.push(described.node.backendNodeId);
  }
  return ids;
}
function findElements(query: Query): Element[] {
  const roots: (Document | ShadowRoot | Element)[] = [document];
  const elements: Element[] = [];
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index];
    if (!root) continue;
    for (const element of root.querySelectorAll("*")) {
      elements.push(element);
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  const scopeSelector = query.scope;
  const scopes = scopeSelector ? elements.filter((el) => el.matches(scopeSelector)) : [];
  if (query.scope && scopes.length !== 1) throw Error("Scope must match one element");
  const scopeElement = scopes[0];
  const scoped = scopeElement ? elements.filter((el) => scopeElement.contains(el)) : elements;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  // A label's trailing colon or required star ("Username:", "Email *") is punctuation.
  const bareLabel = (value: string) => value.replace(/[\s:*]+$/, "");
  const wanted = query.by === "label" ? bareLabel(normalize(query.value)) : normalize(query.value);
  const matches = (text: string) =>
    query.exact === false
      ? normalize(text).toLowerCase().includes(wanted.toLowerCase())
      : normalize(text) === wanted || normalize(text) === normalize(query.value);
  return scoped.filter((el) => matchElement(el, query, matches)).slice(0, 101);
  function matchElement(el: Element, q: Query, match: (text: string) => boolean): boolean {
    if (q.by === "css") return el.matches(q.value);
    if (q.by === "placeholder") return match(el.getAttribute("placeholder") ?? "");
    if (q.by === "label") {
      const label = labelText(el);
      return Boolean(label) && (match(label) || match(bareLabel(label)));
    }
    const text = (el as HTMLElement).innerText ?? el.textContent ?? "";
    return (
      match(text) &&
      ![...el.children].some((child) =>
        match((child as HTMLElement).innerText ?? child.textContent ?? ""),
      )
    );
  }
  function labelText(el: Element): string {
    const control = el as HTMLInputElement;
    const ids = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/);
    const labelled = ids
      .map((id) =>
        el.getRootNode() instanceof Document
          ? (document.getElementById(id)?.textContent ?? "")
          : "",
      )
      .join(" ");
    const label =
      el.getAttribute("aria-label") ||
      labelled.trim() ||
      [...(control.labels ?? [])].map((item) => item.textContent).join(" ");

    return label;
  }
}

export async function isFocusedInput(debuggee: chrome.debugger.Debuggee): Promise<boolean> {
  const result = (await evalIsolated(
    debuggee,
    {
      expression: `(${focusedInput.toString()})()`,
      returnByValue: true,
    },
    { label: "isFocusedInput", ms: 5_000 },
  )) as { result?: { value?: boolean } };
  return result.result?.value === true;
}
function focusedInput() {
  let active: Element | null = document.activeElement;
  for (let i = 0; i < 20 && active; i++) {
    if (active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }
    if (active instanceof HTMLIFrameElement && active.contentDocument?.activeElement) {
      active = active.contentDocument.activeElement;
      continue;
    }
    break;
  }
  return (
    !!active &&
    !active.matches(":disabled,[readonly],[aria-disabled='true']") &&
    (active.matches("input,textarea,select") || (active as HTMLElement).isContentEditable)
  );
}

/**
 * A card-secret field by its words (token-wise): card number, security code, CVV/CVC, expiry.
 * Non-secret billing words (name, address, country, postal code) never match.
 */
export function isCardSecretFieldText(text: string): boolean {
  if (/(^|[\s-])cc-(number|csc|exp)([\s-]|$)/i.test(text)) return true;
  const tokens = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const has = (...words: string[]) => words.some((word) => tokens.includes(word));
  if (has("cvv", "cvc")) return true;
  if (has("cardholder")) return true;
  if (has("card") && has("number", "holder", "expiry", "expiration", "security")) return true;
  if (has("security") && has("code")) return true;
  if (has("expiry", "expiration") && has("date", "card")) return true;
  return false;
}

/**
 * Runs in the field's frame: a card-secret field in a cross-origin iframe. Card secrets are
 * host-only — they are never typed into another origin's frame, however the fill arrived.
 * Reading the top frame's hostname throws across origins, which is itself the signal.
 */
export function cardSecretInForeignFrame(this: HTMLElement): boolean {
  // Self-contained mirror of isCardSecretFieldText: onNode sends this function by source.
  const el = this as HTMLInputElement;
  const text = [
    el.name,
    el.id,
    el.placeholder,
    el.getAttribute("aria-label"),
    el.autocomplete,
  ].join(" ");
  const tokens = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const has = (...words: string[]) => words.some((word) => tokens.includes(word));
  const secret =
    /(^|[\s-])cc-(number|csc|exp)([\s-]|$)/i.test(text) ||
    has("cvv", "cvc", "cardholder") ||
    (has("card") && has("number", "holder", "expiry", "expiration", "security")) ||
    (has("security") && has("code")) ||
    (has("expiry", "expiration") && has("date", "card"));
  if (!secret) return false;
  const win = el.ownerDocument.defaultView;
  const top = win?.top;
  if (!win || !top || top === win) return false;
  try {
    return top.location.hostname !== win.location.hostname;
  } catch {
    return true;
  }
}

/** Refuses a fill of a card-secret field inside a cross-origin iframe; billing fields pass. */
export async function refuseCardSecretFrame(
  debuggee: chrome.debugger.Debuggee,
  id: number,
): Promise<void> {
  if (!(await onNode<boolean>(debuggee, id, cardSecretInForeignFrame).catch(() => false))) return;
  throw new BrowserActionError(
    "CARD_SECRET_FRAME_REFUSED",
    "This field is a card secret (number, security code or expiry) inside another site's frame: card details are only ever typed in the top page, never into an iframe. Non-secret billing fields (name, address, country, postal code) can still be filled there.",
  );
}

/** Fills a text control and returns the value it read back, or undefined when it could not. */
/** A STALE_REF raised before any text went in: the fill may safely resolve again and retry. */
export function staleBeforeInsert(): Error & { beforeInsert: true } {
  return Object.assign(new Error("STALE_REF"), { beforeInsert: true as const });
}

export function isStaleBeforeInsert(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === "STALE_REF" &&
    (error as { beforeInsert?: unknown }).beforeInsert === true
  );
}

/** Which input landed a fill: real keys, one insert (or the editing command), a paste, or the setter. */
export type FillVia = "keys" | "native-setter" | "insertText" | "paste";
export async function fillTextNode(
  debuggee: chrome.debugger.Debuggee,
  id: number,
  value: string,
  options: { pace?: boolean; verify?: boolean } = {},
): Promise<{ readback: string; via: FillVia }> {
  const group = "graft-fill-" + crypto.randomUUID();
  try {
    const source = (await resolveNodeIsolated(
      debuggee,
      { backendNodeId: id, objectGroup: group },
      { label: "fillTextNode" },
    )) as { object?: { objectId?: string } };
    if (!source.object?.objectId) throw staleBeforeInsert();
    const selected = (await send(
      debuggee,
      "Runtime.callFunctionOn",
      {
        objectId: source.object.objectId,
        functionDeclaration: selectTextInput.toString(),
        objectGroup: group,
      },
      { label: "fillTextNode", ms: 5_000 },
    )) as { result?: { objectId?: string }; exceptionDetails?: unknown };
    if (selected.exceptionDetails || !selected.result?.objectId) throw new Error("NOT_EDITABLE");
    const node = (await send(
      debuggee,
      "DOM.describeNode",
      { objectId: selected.result.objectId },
      { label: "fillTextNode" },
    )) as { node?: { backendNodeId?: number } };
    if (!node.node?.backendNodeId) throw staleBeforeInsert();
    const stillConnected = (await send(
      debuggee,
      "Runtime.callFunctionOn",
      {
        objectId: selected.result.objectId,
        functionDeclaration: "function () { return this.isConnected === true; }",
        returnByValue: true,
      },
      { label: "fillTextNode", ms: 2_000 },
    ).catch(() => ({ result: { value: false } }))) as { result?: { value?: boolean } };
    if (!stillConnected.result?.value) throw staleBeforeInsert();
    const keys = selected.result.objectId
      ? await listensForKeys(debuggee, selected.result.objectId, { deep: false })
      : false;
    if (value) await humanType(debuggee, value, { keys, pace: options.pace === true });
    else await clearSelection(debuggee);
    const field = node.node.backendNodeId;
    const kept = await retained(debuggee, field, value);
    if (kept !== undefined) return { readback: kept, via: keys ? "keys" : "insertText" };
    // Rich-text editors (Draft.js, ProseMirror, Lexical, Slate, Quill) can drop or reorder typed
    // characters; the editing command and a paste are what they reliably accept.
    for (const replace of [insertTextCommand, pasteText]) {
      if (!value || !(await onNode<boolean>(debuggee, field, isRichText))) break;
      await onNode(debuggee, field, replace, [value]);
      const after = await retained(debuggee, field, value);
      if (after !== undefined)
        return { readback: after, via: replace === pasteText ? "paste" : "insertText" };
    }
    if (options.verify === false) {
      const actual = await readFieldValue(debuggee, field).catch(() => undefined);
      return { readback: actual ?? "", via: keys ? "keys" : "insertText" };
    }
    throw new InputNotAppliedError(
      "The focused input did not retain the requested value: nothing was applied. Inspect the field before retrying.",
    );
  } finally {
    await send(
      debuggee,
      "Runtime.releaseObjectGroup",
      { objectGroup: group },
      { label: "fillTextNode" },
    ).catch(() => undefined);
  }
}
const KEY_LISTENS = new Set(["keydown", "keypress", "keyup", "beforeinput"]);

/**
 * True when the node, an ancestor, the document, or the window listens for keys. A fill asks
 * about the control only (`deep: false`): a document-level hotkey or analytics listener is not
 * a reason to type a value one key at a time.
 */
export async function listensForKeys(
  debuggee: chrome.debugger.Debuggee,
  objectId: string,
  options?: { deep?: boolean },
): Promise<boolean> {
  if (options?.deep === false) return objectListens(debuggee, objectId);
  let current: string | undefined = objectId;
  let release = false;
  const seen = new Set<string>();
  try {
    while (current && !seen.has(current)) {
      seen.add(current);
      if (await objectListens(debuggee, current)) return true;
      const next = await nextListenerTarget(debuggee, current);
      if (release) await releaseObject(debuggee, current);
      current = next;
      release = true;
    }
    return false;
  } finally {
    if (release && current) await releaseObject(debuggee, current);
  }
}

// DOMDebugger.getEventListeners only lists listeners added in the world the handle belongs to.
// Our handles live in an isolated world, so the page's own listeners are asked about through a
// page-world handle to the same node (DOM.resolveNode and DOM.describeNode run no page script).
async function objectListens(
  debuggee: chrome.debugger.Debuggee,
  objectId: string,
): Promise<boolean> {
  const listens = async (id: string) => {
    const result = (await send(
      debuggee,
      "DOMDebugger.getEventListeners",
      { objectId: id },
      { label: "listensForKeys" },
    ).catch(() => undefined)) as { listeners?: { type?: string }[] } | undefined;
    return Boolean(result?.listeners?.some((listener) => KEY_LISTENS.has(listener.type ?? "")));
  };
  if (await listens(objectId)) return true;
  const page = await pageWorldHandle(debuggee, objectId);
  if (!page) return false;
  try {
    return await listens(page);
  } finally {
    await releaseObject(debuggee, page);
  }
}

/** A handle in the page's own world to the node (or window) `objectId` points at. */
async function pageWorldHandle(
  debuggee: chrome.debugger.Debuggee,
  objectId: string,
): Promise<string | undefined> {
  const described = (await send(
    debuggee,
    "DOM.describeNode",
    { objectId },
    { label: "listensForKeys" },
  ).catch(() => undefined)) as { node?: { backendNodeId?: number } } | undefined;
  const backendNodeId = described?.node?.backendNodeId;
  if (backendNodeId !== undefined) {
    const resolved = (await send(
      debuggee,
      "DOM.resolveNode",
      { backendNodeId },
      { label: "listensForKeys" },
    ).catch(() => undefined)) as { object?: { objectId?: string } } | undefined;
    return resolved?.object?.objectId;
  }
  // Not a node: the walk's last stop is the window. Naming the global calls no page code.
  const kind = (await send(
    debuggee,
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration: "function () { return this === window; }",
      returnByValue: true,
    },
    { label: "listensForKeys", ms: 1_000 },
  ).catch(() => undefined)) as { result?: { value?: boolean } } | undefined;
  if (!kind?.result?.value) return undefined;
  const win = (await send(
    debuggee,
    "Runtime.evaluate",
    { expression: "window" },
    { label: "listensForKeys", ms: 1_000 },
  ).catch(() => undefined)) as { result?: { objectId?: string } } | undefined;
  return win?.result?.objectId;
}

async function nextListenerTarget(
  debuggee: chrome.debugger.Debuggee,
  objectId: string,
): Promise<string | undefined> {
  const result = (await send(
    debuggee,
    "Runtime.callFunctionOn",
    { objectId, functionDeclaration: nextListenerNode.toString() },
    { label: "listensForKeys", ms: 1_000 },
  ).catch(() => undefined)) as { result?: { objectId?: string } } | undefined;
  return result?.result?.objectId;
}

function nextListenerNode(this: Node): Node | null {
  if (this === (window as unknown as Node)) return null;
  if (this.parentNode) return this.parentNode;
  if (this.nodeType === 9) return (this as Document).defaultView as unknown as Node;
  const doc = (this as HTMLElement).ownerDocument;
  if (doc && doc !== this) return doc;
  return null;
}

function releaseObject(debuggee: chrome.debugger.Debuggee, objectId: string): Promise<unknown> {
  return send(debuggee, "Runtime.releaseObject", { objectId }, { label: "listensForKeys" }).catch(
    () => undefined,
  );
}

function selectTextInput(this: HTMLInputElement | HTMLTextAreaElement) {
  if (!editable(this)) return null;
  const root = this.getRootNode() as Document | ShadowRoot;
  this.focus({ preventScroll: true });
  let selected = root.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  while (selected?.shadowRoot?.activeElement)
    selected = selected.shadowRoot.activeElement as HTMLInputElement;
  // Some comboboxes open an overlay and move focus into a replacement input.
  if (!selected || !editable(selected)) return null;
  if (selected.isContentEditable) {
    const selection = selected.ownerDocument.getSelection(),
      range = selected.ownerDocument.createRange();
    range.selectNodeContents(selected);
    selection?.removeAllRanges();
    selection?.addRange(range);
  } else selected.select();
  return selected;
  function editable(element: HTMLElement) {
    return (
      element.isConnected &&
      !element.matches(":disabled,[aria-disabled='true'],[readonly]") &&
      (element.matches("input,textarea") || element.isContentEditable)
    );
  }
}
function inputValue(this: HTMLInputElement | HTMLTextAreaElement) {
  return this.isConnected ? (this.isContentEditable ? this.innerText : this.value) : null;
}
function activeInputValue(): string | null {
  let active: Element | null = document.activeElement;
  for (let i = 0; i < 20 && active?.shadowRoot?.activeElement; i++)
    active = active.shadowRoot.activeElement;
  if (!active || !(active instanceof HTMLElement)) return null;
  if (active.isContentEditable) return active.innerText;
  return "value" in active && typeof (active as HTMLInputElement).value === "string"
    ? (active as HTMLInputElement).value
    : null;
}
/** The value the control holds, when it is the one just typed (editors may adjust spaces). */
async function retained(
  debuggee: chrome.debugger.Debuggee,
  id: number,
  value: string,
): Promise<string | undefined> {
  const actual = await onNode<string | null>(debuggee, id, inputValue).catch(() => null);
  if (actual === value) return actual;
  if (actual === null) {
    const active = (await evalIsolated(
      debuggee,
      { expression: `(${activeInputValue.toString()})()`, returnByValue: true },
      { label: "retained", ms: 2_000 },
    ).catch(() => undefined)) as { result?: { value?: string | null } } | undefined;
    if (active?.result?.value === value) return active.result.value;
    return undefined;
  }
  if (!(await onNode<boolean>(debuggee, id, isRichText))) return undefined;
  const norm = (text: string) =>
    text.replace(/ /g, " ").replace(/\r/g, "").replace(/\n+/g, "\n").trim();
  return norm(actual) === norm(value) ? actual : undefined;
}
function isRichText(this: HTMLElement) {
  return this.isContentEditable;
}
// Both run in the page through onNode, so each selects the editor's contents itself.
function insertTextCommand(this: HTMLElement, text: string) {
  const selection = this.ownerDocument.getSelection(),
    range = this.ownerDocument.createRange();
  this.focus();
  range.selectNodeContents(this);
  selection?.removeAllRanges();
  selection?.addRange(range);
  this.ownerDocument.execCommand("insertText", false, text);
}
function pasteText(this: HTMLElement, text: string) {
  const selection = this.ownerDocument.getSelection(),
    range = this.ownerDocument.createRange();
  this.focus();
  range.selectNodeContents(this);
  selection?.removeAllRanges();
  selection?.addRange(range);
  const data = new DataTransfer();
  data.setData("text/plain", text);
  this.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
}
async function clearSelection(debuggee: chrome.debugger.Debuggee) {
  const event = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 };
  await paceKey(debuggee);
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    { ...event, type: "rawKeyDown" },
    { label: "clearSelection" },
  );
  await send(
    debuggee,
    "Input.dispatchKeyEvent",
    { ...event, type: "keyUp" },
    { label: "clearSelection" },
  );
}

export function selectorState(selector: string, state: string): boolean {
  const elements = [...document.querySelectorAll(selector)];
  const visible = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return (
      (box.width > 0 &&
        box.height > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none") ||
      ((el === document.body || style.display === "contents") &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        [...el.children].some((child) => {
          const rect = child.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }))
    );
  };
  if (state === "attached") return elements.length > 0;
  if (state === "hidden") return elements.every((el) => !visible(el));
  return elements.some(
    (el) =>
      visible(el) &&
      (state !== "editable" ||
        (!el.matches(":disabled,[aria-disabled='true']") &&
          (el.matches("input:not([readonly]),textarea:not([readonly])") ||
            (el as HTMLElement).isContentEditable))),
  );
}
