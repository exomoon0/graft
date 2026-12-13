// ARIA snapshot diffing (Tier 1 #5): the accessibility tree's changes as compact
// `+additions / -removals` lines, so a caller after an action reads what changed instead
// of re-reading the whole snapshot. Identity is the backend node id, the same key the
// id-only diff (`compareTree`) has always used; order is stable: removals follow the
// previous snapshot's order, additions and changes follow the next snapshot's order.

/** The semantic-node fields a diff line and fingerprint are built from. */
export interface AriaDiffNode {
  backendNodeId?: number | undefined;
  ref?: string | undefined;
  role: string;
  name: string;
  value?: string | undefined;
  disabled?: boolean | undefined;
  checked?: boolean | undefined;
  expanded?: boolean | undefined;
  selected?: boolean | undefined;
  pressed?: boolean | "mixed" | undefined;
}

/** One node's previous fingerprint and rendered line, as kept in a tree baseline. */
export interface AriaBaselineEntry {
  fingerprint: string;
  line: string;
}

export interface AriaSnapshotDiff {
  added: number[];
  removed: number[];
  changed: number[];
  unchanged: number;
  /** `+ line` additions, `- line` removals, and `- old` / `+ new` pairs for changes. */
  lines: string[];
  /** True when `lines` hit its cap and later changes are counted but not printed. */
  truncated?: boolean;
  reset?: boolean;
}

/** Most diff lines one answer carries; larger change sets still report exact id lists. */
export const MAX_ARIA_DIFF_LINES = 200;
const MAX_LINE_CHARS = 240;

function flagText(node: AriaDiffNode): string {
  const parts: string[] = [];
  if (node.disabled === true) parts.push(" disabled=true");
  if (node.checked === true) parts.push(" checked=true");
  if (node.expanded === true) parts.push(" expanded=true");
  if (node.selected === true) parts.push(" selected=true");
  if (node.pressed !== undefined) parts.push(` pressed=${String(node.pressed)}`);
  return parts.join("");
}

/**
 * One snapshot line for a node, in the rendered snapshot's own shape
 * (`[id] role "name" =value flags`), so diff lines read like the view they replace.
 */
export function ariaLine(node: AriaDiffNode): string {
  const token = node.backendNodeId !== undefined ? String(node.backendNodeId) : (node.ref ?? "?");
  const name = `"${String(node.name ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 120)}"`;
  const value = node.value !== undefined ? ` = ${String(node.value).slice(0, 80)}` : "";
  const line = `[${token}] ${node.role} ${name}${value}${flagText(node)}`;
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line;
}

/** The fingerprint two snapshots compare a node by: role, name, value and state flags. */
export function ariaFingerprint(node: AriaDiffNode): string {
  return [
    node.role,
    node.name,
    node.value ?? "",
    node.disabled === true,
    node.checked === true,
    node.expanded === true,
    node.selected === true,
    node.pressed ?? "",
  ].join("|");
}

export function ariaBaselineEntry(node: AriaDiffNode): AriaBaselineEntry {
  return { fingerprint: ariaFingerprint(node), line: ariaLine(node) };
}

/**
 * Diffs the next semantic nodes against a previous baseline (`undefined` = first read,
 * a reset where every node is an addition). Pure: the caller stores the next baseline.
 */
export function diffAriaSnapshot(
  previous: ReadonlyMap<number, AriaBaselineEntry> | undefined,
  next: readonly AriaDiffNode[],
): AriaSnapshotDiff & { baseline: Map<number, AriaBaselineEntry> } {
  const baseline = new Map<number, AriaBaselineEntry>();
  for (const node of next) {
    if (typeof node.backendNodeId !== "number") continue;
    baseline.set(node.backendNodeId, ariaBaselineEntry(node));
  }
  const lines: string[] = [];
  let truncated = false;
  const emit = (line: string): void => {
    if (lines.length >= MAX_ARIA_DIFF_LINES) {
      truncated = true;
      return;
    }
    lines.push(line);
  };
  if (!previous) {
    for (const entry of baseline.values()) emit(`+ ${entry.line}`);
    return {
      added: [...baseline.keys()],
      removed: [],
      changed: [],
      unchanged: 0,
      lines,
      ...(truncated ? { truncated } : {}),
      reset: true,
      baseline,
    };
  }
  const added: number[] = [];
  const changed: number[] = [];
  let unchanged = 0;
  for (const [id, entry] of baseline) {
    const before = previous.get(id);
    if (before === undefined) {
      added.push(id);
      emit(`+ ${entry.line}`);
    } else if (before.fingerprint === entry.fingerprint) {
      unchanged++;
    } else {
      changed.push(id);
      emit(`- ${before.line}`);
      emit(`+ ${entry.line}`);
    }
  }
  const removed = [...previous.keys()].filter((id) => !baseline.has(id));
  for (const id of removed) {
    const before = previous.get(id);
    if (before) emit(`- ${before.line}`);
  }
  return {
    added,
    removed,
    changed,
    unchanged,
    lines,
    ...(truncated ? { truncated } : {}),
    baseline,
  };
}
