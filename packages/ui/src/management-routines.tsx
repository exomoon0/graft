import { useState, type ReactElement } from "react";
import type { ManagementSnapshotDto } from "@graft/protocol";
import type { ManagementActionName } from "./management-types.js";
import type { ManagementSurfaceProps } from "./management-surface-props.js";
import { Segmented } from "./segmented.js";
import { EmptyState } from "./empty-state.js";

type Routine = ManagementSnapshotDto["routines"][number];
type Filter = "all" | "active" | "paused";
/** What kind of automation a routine is: its type filter, and the choice when making one. */
export type AutomationType = "schedule" | "watcher" | "sniper" | "webhook";
type TypeFilter = "all" | AutomationType;
type Sort = "name" | "next";

const TYPES: ReadonlyArray<[AutomationType, string]> = [
  ["schedule", "Schedules"],
  ["watcher", "Watches"],
  ["sniper", "At a moment"],
  ["webhook", "Webhooks"],
];

/** What the agent is asked for when a type is picked: creation stays in chat, not a form. */
const TYPE_PROMPT: Record<AutomationType, string> = {
  schedule: "Create a routine on a schedule: ",
  watcher: "Tell me when ",
  sniper: "At exactly ",
  webhook: "When a webhook is called, ",
};

export function automationType(
  routine: Pick<Routine, "checks" | "kind" | "listen" | "webhook">,
): AutomationType {
  if (routine.kind === "snipe") return "sniper";
  // Listening routines and routines that post to an outbound webhook both live under Webhooks.
  if (routine.listen || routine.webhook?.url) return "webhook";
  return routine.checks ? "watcher" : "schedule";
}

export function RoutinesPanel(props: ManagementSurfaceProps): ReactElement {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [type, setType] = useState<TypeFilter>("all");
  const [sort, setSort] = useState<Sort>("name");
  const [expandedId, setExpandedId] = useState("");
  const routines = props.snapshot?.routines ?? [];
  const visible = sortRoutines(
    filterRoutines(routines, filter, query).filter(
      (routine) => type === "all" || automationType(routine) === type,
    ),
    sort,
  );
  return (
    <>
      <RoutineToolbar
        props={props}
        query={query}
        filter={filter}
        type={type}
        sort={sort}
        onQuery={setQuery}
        onFilter={setFilter}
        onType={setType}
        onSort={setSort}
        onCreate={(kind) => props.onSuggest?.(TYPE_PROMPT[kind])}
      />
      <RoutineList
        props={props}
        routines={visible}
        expandedId={expandedId}
        onToggleExpand={(routineId) =>
          setExpandedId((current) => (current === routineId ? "" : routineId))
        }
      />
    </>
  );
}

interface RoutineToolbarProps {
  props: ManagementSurfaceProps;
  query: string;
  filter: Filter;
  type: TypeFilter;
  sort: Sort;
  onQuery(value: string): void;
  onFilter(value: Filter): void;
  onType(value: TypeFilter): void;
  onSort(value: Sort): void;
  onCreate(type: AutomationType): void;
}

/** One compact toolbar: search, the status pills, type and sort as small menus, and New. */
function RoutineToolbar({
  props,
  query,
  filter,
  type,
  sort,
  onQuery,
  onFilter,
  onType,
  onSort,
  onCreate,
}: RoutineToolbarProps): ReactElement {
  return (
    <div className="management-toolbar routines-toolbar">
      <input
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        placeholder="Search automations"
        aria-label="Search automations"
      />
      <Segmented<Filter>
        label="Automation status"
        value={filter}
        options={[
          ["all", "All"],
          ["active", "Active"],
          ["paused", "Paused"],
        ]}
        onChange={onFilter}
      />
      <ToolbarMenu
        label="Automation type"
        value={type}
        options={[["all", "All types"], ...TYPES]}
        onChange={onType}
      />
      <ToolbarMenu
        label="Sort"
        value={sort}
        options={[
          ["name", "Name"],
          ["next", "Next run"],
        ]}
        onChange={onSort}
      />
      <NewAutomation
        disabled={!props.snapshot?.chats.length}
        canAsk={Boolean(props.onSuggest)}
        onCreate={onCreate}
      />
    </div>
  );
}

/** A small labelled menu for the toolbar (type, sort): the native select, quiet chrome. */
function ToolbarMenu<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: ReadonlyArray<readonly [Value, string]>;
  onChange(value: Value): void;
}): ReactElement {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as Value)}
    >
      {options.map(([option, text]) => (
        <option key={option} value={option}>
          {text}
        </option>
      ))}
    </select>
  );
}

/** New automation: pick its type first; every type asks the agent in chat. */
function NewAutomation({
  disabled,
  canAsk,
  onCreate,
}: {
  disabled: boolean;
  canAsk: boolean;
  onCreate(type: AutomationType): void;
}): ReactElement {
  return (
    <details className="new-automation">
      <summary className="graft-button" data-tone="primary" aria-disabled={disabled}>
        New automation
      </summary>
      <div className="new-automation-list" role="menu">
        {TYPES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="menuitem"
            disabled={disabled || !canAsk}
            onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              onCreate(value);
            }}
          >
            {label.replace(/s$/, "")}
          </button>
        ))}
      </div>
    </details>
  );
}

function sortRoutines(routines: Routine[], sort: Sort): Routine[] {
  const next = (routine: Routine): number =>
    routine.nextDueAt ? Date.parse(routine.nextDueAt) : Number.POSITIVE_INFINITY;
  return [...routines].sort((a, b) =>
    sort === "next" ? next(a) - next(b) : a.title.localeCompare(b.title),
  );
}

function RoutineList({
  props,
  routines,
  expandedId,
  onToggleExpand,
}: {
  props: ManagementSurfaceProps;
  routines: Routine[];
  expandedId: string;
  onToggleExpand(routineId: string): void;
}): ReactElement {
  if (!routines.length) {
    if (props.loading) return <p className="graft-sr">Loading automations</p>;
    if (props.snapshot?.routines.length)
      return <p className="management-empty">No automations match this view.</p>;
    return (
      <EmptyState
        text="Automations run a task on a schedule, tell you when a page or site changes, act at an exact moment (a drop or a booking opening), or answer a webhook."
        action="Watch something"
        {...(props.onSuggest ? { onAction: () => props.onSuggest?.("Tell me when ") } : {})}
      />
    );
  }
  return (
    <div className="management-list">
      {routines.map((routine) => (
        <RoutineRow
          props={props}
          routine={routine}
          expanded={routine.routineId === expandedId}
          onToggleExpand={onToggleExpand}
          key={routine.routineId}
        />
      ))}
    </div>
  );
}

/** One watcher as a single line — dot, title, host, cadence, next run, switch — expanding in place. */
function RoutineRow({
  props,
  routine,
  expanded,
  onToggleExpand,
}: {
  props: ManagementSurfaceProps;
  routine: Routine;
  expanded: boolean;
  onToggleExpand(routineId: string): void;
}): ReactElement {
  return (
    <div
      className="management-list-row watcher-row routine-row"
      data-enabled={String(routine.enabled)}
    >
      <div className="routine-row-line">
        <span className="routine-dot" data-enabled={String(routine.enabled)} aria-hidden="true" />
        <button
          type="button"
          className="watcher-open routine-open"
          aria-expanded={expanded}
          aria-controls={`routine-details-${routine.routineId}`}
          onClick={() => onToggleExpand(routine.routineId)}
        >
          <span className="routine-title">{routine.title}</span>
        </button>
        <span className="routine-host">{routineHost(routine)}</span>
        <span className="routine-cadence">{cadenceLabel(routine.schedule)}</span>
        <span className="routine-next">{nextRunLabel(routine)}</span>
        <input
          type="checkbox"
          role="switch"
          className="graft-switch routine-toggle"
          checked={routine.enabled}
          aria-label={`${routine.enabled ? "Pause" : "Resume"} ${routine.title}`}
          onChange={() => perform(props, routine.chatId, "update_routine", toggled(routine))}
        />
      </div>
      {expanded && <RoutineDetails props={props} routine={routine} />}
    </div>
  );
}

/** The first site a routine may use, as a bare host; empty means it is not restricted. */
export function routineHost(routine: Pick<Routine, "sites">): string {
  const first = routine.sites[0] ?? "";
  if (!first) return "Any site";
  try {
    return new URL(first).host.replace(/^www\./, "") || first;
  } catch {
    return first.replace(/^www\./, "");
  }
}

/** A short cadence for the row line; the full schedule label lives in the expanded details. */
export function cadenceLabel(schedule: Routine["schedule"]): string {
  if (schedule.kind === "once") return "Once";
  if (schedule.kind === "interval") {
    const minutes = schedule.everyMinutes;
    if (minutes === 1440) return "Daily";
    if (minutes === 10080) return "Weekly";
    if (minutes % 1440 === 0) return `Every ${minutes / 1440} days`;
    if (minutes % 60 === 0) return `Every ${minutes / 60}h`;
    return `Every ${minutes}m`;
  }
  const days = schedule.daysOfWeek.length;
  if (days === 7) return "Daily";
  if (schedule.daysOfWeek.every((day) => day >= 1 && day <= 5) && days === 5) return "Weekdays";
  return days === 1 ? "Weekly" : `${days} days a week`;
}

/** Next run in one short segment, or why there is none. */
export function nextRunLabel(routine: Pick<Routine, "enabled" | "nextDueAt">): string {
  if (!routine.enabled) return "Paused";
  if (!routine.nextDueAt) return "Not scheduled";
  const when = new Date(routine.nextDueAt);
  const day = when.toLocaleDateString(undefined, { weekday: "short" });
  const time = when.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `Next ${day} ${time}`;
}

/**
 * Everything recurring is a routine; the label says what it costs to run: a check with no model
 * (the agent only wakes when it finds something), or the agent on every run.
 */
export function routineKind(routine: Pick<Routine, "checks" | "kind">): string {
  if (routine.kind === "snipe") return "At an exact moment";
  return routine.checks ? "Watches, no AI" : "Runs the agent";
}

/** Next check, or why it's paused, then the last check. */
export function watcherLine(routine: Routine): string {
  const last = routine.recentRuns[0];
  const head = routine.enabled
    ? `Next ${routine.nextDueAt ? new Date(routine.nextDueAt).toLocaleString() : "not scheduled"}`
    : pauseReason(routine);
  return last ? `${head} · Last check ${new Date(last.createdAt).toLocaleString()}` : head;
}

/**
 * Why a routine is paused. Core doesn't say yet; repeated failures at the top of its history are
 * the usual cause of an auto-pause, so those are named. Otherwise it is just "Paused".
 */
export function pauseReason(routine: Routine): string {
  const failures = [];
  for (const run of routine.recentRuns) {
    if (run.state !== "failed" && run.state !== "unavailable") break;
    failures.push(run);
  }
  if (failures.length < 2) return "Paused";
  const error = failures[0]?.lastError;
  return `Paused after ${failures.length} failed checks${error ? `: ${error}` : ""}`;
}

function toggled(routine: Routine): Record<string, unknown> {
  return {
    routineId: routine.routineId,
    expectedRevision: routine.revision,
    title: routine.title,
    instruction: routine.instruction,
    sites: routine.sites,
    schedule: routine.schedule,
    enabled: !routine.enabled,
    requiredBrowserInstanceId: routine.requiredBrowserInstanceId,
  };
}

/** The row's details, expanded in place: kind and last check, the instruction, history, actions. */
function RoutineDetails({
  props,
  routine,
}: {
  props: ManagementSurfaceProps;
  routine: Routine;
}): ReactElement {
  const toggle = () => perform(props, routine.chatId, "update_routine", toggled(routine));
  const remove = () => {
    if (window.confirm(`Delete “${routine.title}”?`))
      perform(props, routine.chatId, "delete_routine", {
        routineId: routine.routineId,
        expectedRevision: routine.revision,
      });
  };
  return (
    <div className="routine-details" id={`routine-details-${routine.routineId}`}>
      <p className="routine-detail-line">
        {routineKind(routine)} · {watcherLine(routine)} · for {routine.chatTitle}
      </p>
      <p className="routine-detail-line">Schedule: {scheduleLabel(routine.schedule)}</p>
      <pre className="routine-instruction">{routine.instruction}</pre>
      <RoutineActions
        routine={routine}
        onRun={() =>
          perform(props, routine.chatId, "run_routine", { routineId: routine.routineId })
        }
        onToggle={toggle}
        onRemove={remove}
        onOpenChat={() => props.onOpenChat(routine.chatId)}
      />
      <RoutineRunHistory routine={routine} />
    </div>
  );
}

function RoutineActions({
  routine,
  onRun,
  onToggle,
  onRemove,
  onOpenChat,
}: {
  routine: Routine;
  onRun(): void;
  onToggle(): void;
  onRemove(): void;
  onOpenChat(): void;
}): ReactElement {
  return (
    <div className="routine-actions">
      <button type="button" disabled={!routine.enabled} onClick={onRun}>
        Run now
      </button>
      <button type="button" onClick={onToggle}>
        {routine.enabled ? "Pause" : "Resume"}
      </button>
      <button type="button" onClick={onRemove}>
        Delete
      </button>
      <button type="button" onClick={onOpenChat}>
        Open Chat
      </button>
    </div>
  );
}

function RoutineRunHistory({ routine }: { routine: Routine }): ReactElement {
  return (
    <>
      <h3>History</h3>
      {routine.recentRuns.length ? (
        routine.recentRuns.map((run) => (
          <div className="routine-run" key={run.runId} data-state={run.state}>
            <span>{RUN_LABELS[run.state] ?? run.state}</span>
            <time>{new Date(run.createdAt).toLocaleString()}</time>
            {run.lastError && <p>{run.lastError}</p>}
          </div>
        ))
      ) : (
        <p className="management-empty">No checks yet.</p>
      )}
    </>
  );
}

function filterRoutines(routines: readonly Routine[], filter: Filter, query: string): Routine[] {
  const normalized = query.toLowerCase();
  return routines.filter((routine) => {
    const matchesFilter = filter === "all" || routine.enabled === (filter === "active");
    return (
      matchesFilter &&
      `${routine.title} ${routine.chatTitle} ${routine.sites.join(" ")}`
        .toLowerCase()
        .includes(normalized)
    );
  });
}

function perform(
  props: ManagementSurfaceProps,
  chatId: string,
  action: ManagementActionName,
  input: Record<string, unknown>,
): void {
  props.onAction(chatId, action, input);
}

function scheduleLabel(schedule: Routine["schedule"]): string {
  if (schedule.kind === "once")
    return `Once at ${new Date(schedule.atUtc).toLocaleString()} · ${schedule.timeZone}`;
  return schedule.kind === "interval"
    ? `Every ${schedule.everyMinutes} minutes · ${schedule.timeZone}`
    : `${schedule.daysOfWeek.join(", ")} at ${schedule.localTime} · ${schedule.timeZone}`;
}

const RUN_LABELS: Partial<Record<Routine["recentRuns"][number]["state"], string>> = {
  completed: "Checked",
  failed: "Failed",
  unavailable: "Browser unavailable",
  skipped: "Skipped",
  coalesced: "Merged with the next check",
  running: "Checking now",
  pending: "Waiting",
  due: "Due",
};
