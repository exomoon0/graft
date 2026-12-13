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
  const [selectedId, setSelectedId] = useState("");
  const routines = props.snapshot?.routines ?? [];
  const selected = routines.find((item) => item.routineId === selectedId);
  const visible = sortRoutines(
    filterRoutines(routines, filter, query).filter(
      (routine) => type === "all" || automationType(routine) === type,
    ),
    sort,
  );
  if (selected)
    return <RoutineDetail props={props} routine={selected} onBack={() => setSelectedId("")} />;
  return (
    <>
      <RoutineToolbar
        props={props}
        query={query}
        filter={filter}
        onQuery={setQuery}
        onFilter={setFilter}
        onCreate={(kind) => props.onSuggest?.(TYPE_PROMPT[kind])}
      />
      <AutomationFilters type={type} sort={sort} onType={setType} onSort={setSort} />
      <RoutineList props={props} routines={visible} onSelect={setSelectedId} />
    </>
  );
}

function RoutineToolbar({
  props,
  query,
  filter,
  onQuery,
  onFilter,
  onCreate,
}: {
  props: ManagementSurfaceProps;
  query: string;
  filter: Filter;
  onQuery(value: string): void;
  onFilter(value: Filter): void;
  onCreate(type: AutomationType): void;
}): ReactElement {
  return (
    <div className="management-toolbar">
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
      <NewAutomation
        disabled={!props.snapshot?.chats.length}
        canAsk={Boolean(props.onSuggest)}
        onCreate={onCreate}
      />
    </div>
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

/** For power users: narrow by type, and sort by name or by what runs next. */
function AutomationFilters({
  type,
  sort,
  onType,
  onSort,
}: {
  type: TypeFilter;
  sort: Sort;
  onType(value: TypeFilter): void;
  onSort(value: Sort): void;
}): ReactElement {
  return (
    <div className="management-toolbar automation-filters">
      <Segmented<TypeFilter>
        label="Automation type"
        value={type}
        options={[["all", "All types"], ...TYPES]}
        onChange={onType}
      />
      <Segmented<Sort>
        label="Sort"
        value={sort}
        options={[
          ["name", "Name"],
          ["next", "Next run"],
        ]}
        onChange={onSort}
      />
    </div>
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
  onSelect,
}: {
  props: ManagementSurfaceProps;
  routines: Routine[];
  onSelect(routineId: string): void;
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
        <div className="management-list-row watcher-row" key={routine.routineId}>
          <button
            type="button"
            className="watcher-open"
            onClick={() => onSelect(routine.routineId)}
          >
            <strong>
              {routine.title}
              <span className="routine-kind" data-checks={String(Boolean(routine.checks))}>
                {routineKind(routine)}
              </span>
            </strong>
            <small>{watcherLine(routine)}</small>
          </button>
          {routine.enabled ? (
            <span className="routine-status enabled">Active</span>
          ) : (
            <button
              type="button"
              className="watcher-resume"
              onClick={() => perform(props, routine.chatId, "update_routine", toggled(routine))}
            >
              Resume
            </button>
          )}
        </div>
      ))}
    </div>
  );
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

function RoutineDetail({
  props,
  routine,
  onBack,
}: {
  props: ManagementSurfaceProps;
  routine: Routine;
  onBack(): void;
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
    <div className="routine-detail">
      <button className="management-back" type="button" onClick={onBack}>
        ‹ All routines
      </button>
      <RoutineSummary routine={routine} />
      <h3>Instruction</h3>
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

function RoutineSummary({ routine }: { routine: Routine }): ReactElement {
  return (
    <>
      <div className="management-card-heading">
        <div>
          <h2>{routine.title}</h2>
          <p>For {routine.chatTitle}</p>
        </div>
        <span className={`routine-status ${routine.enabled ? "enabled" : "paused"}`}>
          {routine.enabled ? "Active" : "Paused"}
        </span>
      </div>
      <dl className="management-facts">
        <div>
          <dt>{routine.enabled ? "Next check" : "Status"}</dt>
          <dd>
            {routine.enabled
              ? routine.nextDueAt
                ? new Date(routine.nextDueAt).toLocaleString()
                : "Not scheduled"
              : pauseReason(routine)}
          </dd>
        </div>
        <div>
          <dt>Schedule</dt>
          <dd>{scheduleLabel(routine.schedule)}</dd>
        </div>
      </dl>
    </>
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
      matchesFilter && `${routine.title} ${routine.chatTitle}`.toLowerCase().includes(normalized)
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
