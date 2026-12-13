import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import type { ComposerModel } from "./chat-composer.js";
import { ProviderIcon } from "./provider-icon.js";
import { effortLabel, modelKey } from "./pi-model-key.js";

interface SubmenuProps {
  thinkingLevel?: string | undefined;
  onSelectThinking?: ((model: ComposerModel, level: string) => void) | undefined;
}

export function ModelOptions({
  models,
  query,
  selectedKey,
  thinkingLevel,
  onQuery,
  onSelect,
  onSelectThinking,
  onManage,
}: {
  models: readonly ComposerModel[];
  query: string;
  selectedKey: string;
  /** The active model's effort, marked in a cascading submenu. */
  thinkingLevel?: string | undefined;
  onQuery(value: string): void;
  onSelect(model: ComposerModel): void;
  /** Level pick from a model's cascading submenu; absent elsewhere (no submenu, no chevron). */
  onSelectThinking?: ((model: ComposerModel, level: string) => void) | undefined;
  onManage?: (() => void) | undefined;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  // The model whose thinking submenu cascades beside it (hovered or focused).
  const [cascading, setCascading] = useState<string | null>(null);
  const capable = (model: ComposerModel): boolean =>
    Boolean(onSelectThinking && model.thinkingLevels?.length);
  const hover = (key: string): void => {
    const model = key ? models.find((item) => modelKey(item) === key) : undefined;
    setCascading(model && capable(model) ? key : null);
  };
  return (
    <div
      ref={root}
      className="pi-picker-menu"
      role="dialog"
      aria-label="Choose model"
      onKeyDown={(event) => menuKeyDown(event, root.current, models, capable, setCascading)}
    >
      <SearchField query={query} onQuery={onQuery} />
      <ModelGroupsList
        models={models}
        selectedKey={selectedKey}
        cascading={cascading}
        capable={capable}
        hover={hover}
        onSelect={onSelect}
        {...{ thinkingLevel, onSelectThinking }}
      />
      {onManage && (
        <button type="button" className="pi-picker-manage" onClick={onManage}>
          Add or manage models…
        </button>
      )}
    </div>
  );
}

function SearchField({
  query,
  onQuery,
}: {
  query: string;
  onQuery(value: string): void;
}): ReactElement {
  return (
    <label className="pi-picker-search">
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="8.5" cy="8.5" r="5.5" />
        <path d="m12.5 12.5 4 4" />
      </svg>
      <input
        type="search"
        value={query}
        placeholder="Search models"
        aria-label="Search models"
        onChange={(event) => onQuery(event.target.value)}
      />
    </label>
  );
}

function ModelGroupsList(
  props: {
    models: readonly ComposerModel[];
    selectedKey: string;
    cascading: string | null;
    capable(model: ComposerModel): boolean;
    hover(key: string): void;
    onSelect(model: ComposerModel): void;
  } & SubmenuProps,
): ReactElement {
  // The active model pins to the top, above every provider group (the groups skip it, so it
  // never appears twice; under a search it pins only when the search matches it).
  const current = props.models.find((model) => modelKey(model) === props.selectedKey);
  const providers = [...new Set(props.models.map((model) => model.provider))].sort();
  const option = (model: ComposerModel): ReactElement => (
    <ModelOption
      key={modelKey(model)}
      model={model}
      selected={modelKey(model) === props.selectedKey}
      cascading={props.cascading === modelKey(model) && props.capable(model)}
      capable={props.capable(model)}
      levelSelected={
        modelKey(model) === props.selectedKey && props.thinkingLevel
          ? props.thinkingLevel
          : undefined
      }
      onHover={props.hover}
      onSelect={props.onSelect}
      onSelectThinking={props.onSelectThinking}
    />
  );
  return (
    <div className="pi-picker-options" role="listbox" aria-label="Available Pi models">
      {current && (
        <section className="pi-picker-group" aria-label="Current model">
          <h3>Current</h3>
          {option(current)}
        </section>
      )}
      {providers.map((provider) => (
        <section key={provider} className="pi-picker-group" aria-label={provider}>
          <h3>{provider}</h3>
          {props.models
            .filter((model) => model.provider === provider && modelKey(model) !== props.selectedKey)
            .map(option)}
        </section>
      ))}
      {!props.models.length && <p className="pi-picker-empty">No models match that search.</p>}
    </div>
  );
}

function ModelOption(props: {
  model: ComposerModel;
  selected: boolean;
  capable: boolean;
  cascading: boolean;
  levelSelected: string | undefined;
  onHover(key: string): void;
  onSelect(model: ComposerModel): void;
  onSelectThinking?: ((model: ComposerModel, level: string) => void) | undefined;
}): ReactElement {
  const { model, cascading } = props;
  const key = modelKey(model);
  const wrap = useRef<HTMLDivElement>(null);
  // Where the cascading submenu anchors: fixed beside this row, taken from its rect on
  // hover/focus (the scrolling list would clip an absolutely positioned submenu).
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const place = (): void => {
    const rect = wrap.current?.getBoundingClientRect();
    if (!rect) return;
    // Beside the row on the right, or on its left when the right side would leave the
    // viewport (the side panel's popover hugs the right edge).
    const viewport = globalThis.innerWidth ?? rect.right + 156;
    const left = rect.right + 156 <= viewport ? rect.right + 6 : Math.max(8, rect.left - 156);
    setAnchor({ left, top: rect.top });
  };
  const show = (): void => {
    place();
    props.onHover(key);
  };
  // Opening narrows the popover (orb.css), which moves this row: re-anchor once laid out.
  useEffect(place, [cascading]);
  return (
    <div
      ref={wrap}
      className="pi-picker-option-wrap"
      data-cascading={String(cascading)}
      onMouseEnter={show}
      onMouseLeave={() => props.onHover("")}
      onFocus={show}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) props.onHover("");
      }}
    >
      <OptionRow {...props} />
      {cascading && anchor && props.onSelectThinking && (
        <ThinkingSubmenu
          model={model}
          anchor={anchor}
          levelSelected={props.levelSelected}
          onSelectThinking={props.onSelectThinking}
        />
      )}
    </div>
  );
}

function OptionRow(props: {
  model: ComposerModel;
  selected: boolean;
  capable: boolean;
  cascading: boolean;
  onSelect(model: ComposerModel): void;
}): ReactElement {
  const { model, selected, capable, cascading } = props;
  return (
    <button
      type="button"
      role="option"
      data-model-id={model.id}
      data-model-key={modelKey(model)}
      aria-selected={selected}
      {...(capable ? { "aria-haspopup": "listbox" as const, "aria-expanded": cascading } : {})}
      onClick={() => props.onSelect(model)}
    >
      <span className="pi-picker-option-label">
        <ProviderIcon provider={model.provider} modelId={model.id} />
        {model.name}
      </span>
      <span className="pi-picker-option-trail">
        {capable && (
          <span className="pi-picker-option-chevron" aria-hidden="true">
            ›
          </span>
        )}
        {selected && (
          <span className="pi-picker-option-check" aria-hidden="true">
            ✓
          </span>
        )}
      </span>
    </button>
  );
}

function ThinkingSubmenu(props: {
  model: ComposerModel;
  anchor: { left: number; top: number };
  levelSelected: string | undefined;
  onSelectThinking?: ((model: ComposerModel, level: string) => void) | undefined;
}): ReactElement {
  const { model, levelSelected, onSelectThinking } = props;
  return (
    <div
      className="pi-picker-options pi-picker-submenu"
      role="listbox"
      aria-label={`${model.name} thinking effort`}
      style={props.anchor}
    >
      {model.thinkingLevels.map((level) => (
        <button
          key={level}
          type="button"
          role="option"
          data-level={level}
          data-model-key={modelKey(model)}
          aria-selected={level === levelSelected}
          onClick={() => onSelectThinking?.(model, level)}
        >
          <span className="pi-picker-option-label">{effortLabel(level)}</span>
          {level === levelSelected && (
            <span className="pi-picker-option-check" aria-hidden="true">
              ✓
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * Arrow keys walk the list (wrapping); → opens the focused model's submenu and steps into it,
 * ← steps back out. Enter and Space keep their native click; Escape closes the whole picker
 * (the details dismiss in pi-model-picker). Search-box ↓ enters the list at the first model.
 */
function menuKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  root: HTMLDivElement | null,
  models: readonly ComposerModel[],
  capable: (model: ComposerModel) => boolean,
  setCascading: (key: string | null) => void,
): void {
  if (!root) return;
  if (levelKeyDown(event, root, setCascading)) return;
  optionKeyDown(event, root, models, capable, setCascading);
}

function levelKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  root: HTMLDivElement,
  setCascading: (key: string | null) => void,
): boolean {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-level]");
  const list = button?.parentElement;
  if (!button || !list) return false;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "ArrowLeft")
    return false;
  event.preventDefault();
  if (event.key === "ArrowLeft") {
    setCascading(null);
    focusModel(root, button.dataset.modelKey ?? "");
    return true;
  }
  const levels = [...list.querySelectorAll<HTMLButtonElement>("[data-level]")];
  const step = event.key === "ArrowDown" ? 1 : levels.length - 1;
  levels[(levels.indexOf(button) + step) % levels.length]?.focus();
  return true;
}

function optionKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  root: HTMLDivElement,
  models: readonly ComposerModel[],
  capable: (model: ComposerModel) => boolean,
  setCascading: (key: string | null) => void,
): void {
  const option = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-model-id]");
  if (
    event.key === "ArrowRight" &&
    option &&
    openSubmenu(event, root, models, capable, option, setCascading)
  )
    return;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const options = [...root.querySelectorAll<HTMLButtonElement>("[data-model-id]")];
  if (!options.length) return;
  event.preventDefault();
  const step = event.key === "ArrowDown" ? 1 : options.length - 1;
  const at = option ? options.indexOf(option) : -1;
  options[at < 0 ? 0 : (at + step) % options.length]?.focus();
}

function openSubmenu(
  event: KeyboardEvent<HTMLDivElement>,
  root: HTMLDivElement,
  models: readonly ComposerModel[],
  capable: (model: ComposerModel) => boolean,
  option: HTMLButtonElement,
  setCascading: (key: string | null) => void,
): boolean {
  const model = models.find((item) => modelKey(item) === option.dataset.modelKey);
  if (!model || !capable(model)) return false;
  event.preventDefault();
  setCascading(modelKey(model));
  requestAnimationFrame(() => focusLevel(root, modelKey(model)));
  return true;
}

function focusLevel(root: HTMLDivElement, key: string): void {
  root
    .querySelector<HTMLButtonElement>(`[data-level][data-model-key="${escapeKey(key)}"]`)
    ?.focus();
}

function focusModel(root: HTMLDivElement, key: string): void {
  root
    .querySelector<HTMLButtonElement>(`[data-model-id][data-model-key="${escapeKey(key)}"]`)
    ?.focus();
}

/** A model key (JSON) quoted into an attribute selector. */
function escapeKey(key: string): string {
  return globalThis.CSS?.escape ? globalThis.CSS.escape(key) : key.replace(/["\\]/g, "\\$&");
}
