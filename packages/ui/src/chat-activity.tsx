import { FileLink } from "./file-links.js";
import { useEffect, useRef, type ReactElement, type ReactNode } from "react";
import type { ToolGroup, ToolStep } from "./transcript-model.js";
import { describeToolAction, describeToolGroup, toolKind } from "./chat-activity-summary.js";
import { projectEditDiff, ToolEditDiff } from "./tool-edit-diff.js";
import { ActivityIcon, DisclosureChevron } from "./activity-icons.js";
import { BrowserCallRows, browserActionValues } from "./activity-browser-call.js";
import { ToolStepFooter } from "./activity-tool-details.js";
import { toolUiRendererFor } from "./tool-ui-registry.js";
import { ToolResultView } from "./tool-result-view.js";
import { ToolImages } from "./tool-images.js";
import { ToolNarration } from "./tool-narration.js";
import { StepMeta } from "./run-cards.js";
import { formatProgress } from "./run-model.js";

/** One turn's tool calls as its rows. The turn's header (its duration) is drawn by the turn. */
export function ChatActivityGroup({
  group,
  streaming = false,
  children,
}: {
  group: ToolGroup;
  streaming?: boolean;
  children?: ReactNode;
}): ReactElement | null {
  const active = latestRunningStep(group);
  if (!group.steps.length) return null;
  const action = latestAction(group, active);
  if (!action) return null;
  return (
    <div className="activity-group">
      <ActivityBundle
        group={group}
        action={action}
        failed={group.steps.some((step) => step.isError)}
        children={children}
        streaming={streaming}
      />
    </div>
  );
}

function ToolStepRow({
  step,
  group,
  ancestors,
}: {
  step: ToolStep;
  group: ToolGroup;
  ancestors: ReadonlySet<string>;
}): ReactElement {
  // A browser_code cell is one row with a live label; its engine steps (every evaluate, click
  // and read) stay in its details instead of becoming a row each while it runs.
  const browserActions =
    step.toolName === "browser_code" ? [] : browserActionValues(step.arguments);
  if (browserActions.length > 0) return <BrowserCallRows step={step} actions={browserActions} />;
  const nextAncestors = new Set(ancestors).add(step.toolCallId);
  const children = group.steps.filter(
    (candidate) =>
      candidate.parentToolCallId === step.toolCallId && !nextAncestors.has(candidate.toolCallId),
  );
  const label = toolStateLabel(step);
  return (
    <details
      className="activity-step"
      data-tool-call-id={step.toolCallId}
      data-state={step.state}
      data-failed={String(step.isError)}
    >
      <summary>
        <ActivityIcon toolName={step.toolName} />
        <span className="activity-step-name">
          <ToolActionLabel step={step} />
        </span>
        {step.state !== "running" && (
          <StepMeta path={step.path} durationMs={step.durationMs ?? measured(step)} />
        )}
        {step.state === "running" && step.progress && (
          <span className="run-step-meta">{formatProgress(step.progress)}</span>
        )}
        {label && <span className="activity-state-badge">{label}</span>}
        <DisclosureChevron />
      </summary>
      <ToolNarration step={step} />
      <ToolBody step={step} />
      <ToolImages step={step} />
      {step.nestedCalls?.complete === false && (
        <p className="activity-incomplete">Some nested call details were not retained.</p>
      )}
      <NestedCalls step={step} group={group} children={children} ancestors={nextAncestors} />
      <ToolStepFooter step={step} />
    </details>
  );
}

function NestedCalls({
  step,
  group,
  children,
  ancestors,
}: {
  step: ToolStep;
  group: ToolGroup;
  children: readonly ToolStep[];
  ancestors: ReadonlySet<string>;
}): ReactElement | null {
  if (!children.length) return null;
  return (
    <section className="activity-nested" aria-label={`Nested calls for ${step.toolName}`}>
      <p className="activity-nested-heading">Nested calls</p>
      <div className="activity-steps">
        {children.map((child) => (
          <ToolStepRow key={child.key} step={child} group={group} ancestors={ancestors} />
        ))}
      </div>
    </section>
  );
}

function rootSteps(group: ToolGroup): ToolStep[] {
  const ids = new Set(group.steps.map((step) => step.toolCallId));
  const roots = group.steps.filter(
    (step) => !step.parentToolCallId || !ids.has(step.parentToolCallId),
  );
  return roots.length ? roots : group.steps.slice(0, 1);
}

function latestAction(group: ToolGroup, active: ToolStep | undefined): ToolStep | undefined {
  if (active) return active;
  const parentIds = new Set(group.steps.map((step) => step.parentToolCallId));
  const leaves = group.steps.filter((step) => !parentIds.has(step.toolCallId));
  return [...(leaves.length ? leaves : group.steps)].sort(
    (left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0),
  )[0];
}

function toolStateLabel(step: ToolStep): string {
  if (step.isError || step.state === "failed") return "Error";
  return "";
}

function ToolActionLabel({ step }: { step: ToolStep }): ReactElement {
  const diff = projectEditDiff(step);
  const description = describeToolAction(step);
  const path = ["path", "filePath", "file_path", "file", "filename"]
    .map((key) => step.arguments[key])
    .find((value): value is string => typeof value === "string");
  if (!path || toolKind(step.toolName) !== "file") return <>{description}</>;
  const filename = path.replaceAll("\\", "/").split("/").at(-1) ?? path;
  const prefix = description.endsWith(filename)
    ? description.slice(0, -filename.length)
    : description + " ";
  return (
    <>
      {prefix}
      <span className="activity-filename">
        <FileLink path={path}>{filename}</FileLink>
      </span>
      {diff?.confirmed && !diff.truncated && (
        <span className="inline-edit-count" title="Counts from Pi's change diff">
          <span className="diff-count-added">+{diff.added}</span>
          <span className="diff-count-removed">−{diff.removed}</span>
        </span>
      )}
    </>
  );
}

function ToolBody({ step }: { step: ToolStep }): ReactElement {
  const editPreview = projectEditDiff(step);
  // The tool's own registered renderer when it has one (shell/code built-ins included);
  // otherwise the generic result view, except beside an edit diff where it only shows errors.
  const renderer = toolUiRendererFor(step.toolName);
  return (
    <>
      {renderer?.(step)}
      {renderer === null && !editPreview && <ToolResultView step={step} compact />}
      {editPreview && <ToolEditDiff step={step} />}
      {editPreview && step.isError && <ToolResultView step={step} compact />}
    </>
  );
}

function ActivityBundle({
  streaming = false,
  group,
  action,
  failed,
  children,
}: {
  group: ToolGroup;
  action: ToolStep;
  failed: boolean;
  children?: ReactNode;
  streaming?: boolean;
}): ReactElement {
  const bundle = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (bundle.current) bundle.current.open = streaming;
  }, [streaming, group.steps.length]);
  const summaryIcon = group.steps.find((step) => /edit|write/i.test(step.toolName)) ?? action;
  const roots = rootSteps(group);
  const showSummary = roots.length > 1;
  const content = (
    <>
      {" "}
      {!showSummary && (
        <>
          {children}
          {roots.map((step) => (
            <ToolStepRow key={step.key} step={step} group={group} ancestors={new Set()} />
          ))}
        </>
      )}
      {showSummary && (
        <details ref={bundle} className="activity-bundle" data-failed={String(failed)}>
          <summary>
            <ActivityIcon toolName={summaryIcon.toolName} />
            <span className="activity-bundle-label">{describeToolGroup(group)}</span>
            <DisclosureChevron />
          </summary>
          <div className="activity-steps">
            {children}
            {roots.map((step) => (
              <ToolStepRow key={step.key} step={step} group={group} ancestors={new Set()} />
            ))}
          </div>
        </details>
      )}
    </>
  );
  return content;
}

function latestRunningStep(group: ToolGroup): ToolStep | undefined {
  return group.steps
    .filter((step) => step.state === "running")
    .sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))[0];
}

function measured(step: ToolStep): number | undefined {
  return step.endedAt === undefined ? undefined : Math.max(0, step.endedAt - step.startedAt);
}
