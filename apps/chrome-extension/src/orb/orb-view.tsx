import { useEffect, useState, type KeyboardEvent, type ReactElement } from "react";
import {
  PiModelPicker,
  useDeveloperMode,
  type AnswerFooter,
  type AnswerOffer,
  type BoxLine,
  type ComposerModel,
  type EffectiveComposerModel,
  type SiteCounts,
  type TranscriptRow,
} from "@graft/ui";
import { AnswerInPlace, answerFits } from "./orb-answer.js";
import {
  Palette,
  RunTabPills,
  SendButton,
  TargetChip,
  TeachPill,
  paletteMatches,
  verbPrefill,
  type OrbTargetChip,
  type InstantAction,
  type PaletteVerb,
  type RunTab,
} from "./orb-view-parts.js";
import { InstantChips } from "./orb-view-parts.js";
import {
  Glyph,
  GLYPHS,
  HandoffBar,
  PopOut,
  TranscriptPane,
  WorkingBar,
  type HandoffAsk,
} from "./orb-bars.js";
import { wantsTypedAnswer } from "./orb-handoff-island.js";

export type { OrbTargetChip } from "./orb-view-parts.js";

// The cursor's one box. It morphs between four faces and never swaps to a second surface:
// compose (+, the field, ↗ and Send), the one-line working bar (the dot wave, the latest step,
// Stop and ↗), the live transcript opened in place from that bar (the side panel's own turns,
// with the composer under it), and the compact "Waiting on you" hand-off. A finished answer
// dries in place with an inline Copy button attached right after the response. A failed step is a
// normal transcript row while the agent recovers; a turn that ends in an error says so in the same
// place, with the composer right below. Nothing promotes to the panel by itself: only ↗ or ⌘↵.

export interface OrbViewModel {
  host: string;
  /** The chat this orb started, once the first message is sent. */
  chatId: string | undefined;
  notice: string;
  /** The chat asks the user something: the question, answered by typing here (or in the side panel). */
  ask: string;
  busy: boolean;
  /** The unsent text kept for this tab while the box was closed. */
  draft?: string;
  /** This tab records the site's requests while the user browses (Teach). */
  learning: boolean;
  /** Distinct APIs the current teaching session mapped. */
  learnFound?: number;
  /** `Learned 4 APIs on flipkart.com`, for a few seconds after Done. */
  learned?: string;
  /** What Graft knows about this site, from the registry; absent until read. Not shown in the box. */
  xray?: SiteCounts;
  /** The first few summons with no page signal show `Type / for Teach, Watch, Fill`. */
  hint?: boolean;
  /** When the current run started here, for the working bar's `4s`. */
  startedAt?: number;
  /** How long the finished run took, retained on the model. */
  durationMs?: number;
  /** The message this run answers, echoed muted above the answer. */
  asked?: string;
  /** The page has a form worth filling (3 or more visible, enabled fields). */
  fillForm?: boolean;
  /** What the pointer was on, or the selection, when the cursor was summoned. */
  target?: OrbTargetChip;
  chats: { chatId: string; title: string; updatedAt: string }[];
  /** Tabs the first message carries as context; this tab to start with. */
  context: OrbTab[];
  /** Open tabs to add, while the + list is open. */
  tabChoices: OrbTab[] | null;
  running: ReadonlySet<string>;
  needs: ReadonlySet<string>;
  /** The step, or the answer once the run ends. Absent before a run. */
  line?: BoxLine;
  /** Learned line, speed line and offers under a finished answer. */
  footer?: AnswerFooter;
  /** Tabs the finished run left open in the background, one click away. */
  runTabs?: RunTab[];
  /** Closed while a run shows: the box is the one-line working bar beside the cursor. */
  folded?: boolean;
  /** The working bar was clicked: the same box shows the live transcript in place. */
  expanded?: boolean;
  /** The engine's hand-off ask, handed to this box instead of a card on the page. */
  handoff?: { message: string; confirm?: string } | undefined;
  /** The engine's latest step caption while the agent drives the page. */
  caption?: string;
  /** The chat, as the side panel renders it. */
  rows?: readonly TranscriptRow[];
  /** The model catalog for the pickers under the field; absent until read. */
  models?: readonly ComposerModel[];
  /** The model the next message starts with (the picker's choice, else the catalog default). */
  model?: EffectiveComposerModel | null;
  /** Thinking levels the current model supports. */
  thinkingLevels?: readonly string[];
  thinkingLevel?: string;
}

export interface OrbTab {
  tabId: number;
  title: string;
  host: string;
  favIconUrl?: string;
}

export interface OrbViewActions {
  submit(text: string): void;
  /** The field changed: kept per tab so closing the box never loses it. */
  draft?(text: string): void;
  /** Fold the chat away; the orb stays with a pill under it while the run goes on. */
  minimize(): void;
  selectChat(chatId: string): void;
  newChat(): void;
  loadChats(): void;
  /** The transcript, in the side panel beside this page. */
  toSidePanel(): void;
  answerOffer(offer: AnswerOffer): void;
  answerWrong(): void;
  /** The working bar opens the live transcript in place; collapse folds it back. */
  expand(): void;
  collapse(): void;
  stop(): void;
  /** The hand-off: I'm done (with the typed answer, if any), or Skip. */
  handoffDone(answer: string): void;
  handoffSkip(): void;
  /** ⌘↵: open the side panel on this chat, sending the draft there first when there is one. */
  promote(text?: string): void;
  copyAnswer(): void;
  dismissHint(): void;
  toggleLearning(): void;
  removeContext(tabId: number): void;
  /** Opens (or closes) the list of open tabs to add as context. */
  pickTabs(): void;
  addContext(tabId: number): void;
  /** Opens the Manage tab, at a route like `#sites?host=…`. */
  openManage(route?: string): void;
  removeTarget(): void;
  /** A selection chip: summarize, translate, rewrite, copy code, or search the image. */
  instant(action: InstantAction): void;
  /** Shows the pointed-at element's outline on the page again, while the chip is hovered. */
  hoverTarget(on: boolean): void;
  /** Switches to a tab the run opened in the background. */
  jumpToTab(tabId: number): void;
  /** The model picker under the field chose a model for this box's next chat. */
  selectModel(model: ComposerModel): void;
  selectThinking(level: string): void;
  /** "Add or manage models…": the Manage tab's Models page. */
  openModels(): void;
}

export function OrbBox({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  if (model.learning)
    return (
      <div className="island" data-state="teach">
        <TeachPill found={model.learnFound ?? 0} onDone={actions.toggleLearning} />
      </div>
    );
  const state = islandState(model);
  return (
    <div className="island" data-state={state}>
      <IslandFace state={state} model={model} actions={actions} />
    </div>
  );
}

export type IslandState = "compose" | "working" | "answer" | "handoff" | "transcript";

/** What the one box is showing, for its size and its face. */
export function islandState(model: OrbViewModel): IslandState {
  if (model.handoff || model.ask) return "handoff";
  if (model.expanded) return "transcript";
  if (model.folded) return "working";
  const line = model.line;
  if (!line) return "compose";
  return line.more ? "answer" : "working";
}

function IslandFace({
  state,
  model,
  actions,
}: {
  state: IslandState;
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  if (state === "handoff") return <Handoff model={model} actions={actions} />;
  if (state === "working")
    return (
      <WorkingBar
        text={barLine(model)}
        live={running(model)}
        startedAt={model.startedAt}
        onExpand={actions.expand}
        onStop={actions.stop}
        onPopOut={actions.toSidePanel}
      />
    );
  if (state === "transcript")
    return (
      <TranscriptPane
        rows={model.rows ?? []}
        running={running(model)}
        onCollapse={actions.collapse}
        onPopOut={actions.toSidePanel}
      >
        <Compose model={model} actions={actions} />
      </TranscriptPane>
    );
  return (
    <>
      {state === "answer" ? <Answer model={model} actions={actions} /> : null}
      <Compose model={model} actions={actions} />
    </>
  );
}

/** A run still going: a step line, not a finished answer. */
function running(model: OrbViewModel): boolean {
  return Boolean(model.line && !model.line.more) || Boolean(model.caption);
}

/** The working bar's line: the engine's live caption, else the run's latest step or answer. */
export function barLine(model: OrbViewModel): string {
  if (model.caption && running(model)) return model.caption;
  const line = model.line;
  if (!line) return model.caption || "Working";
  return line.title ?? line.text.split(/\r?\n/)[0] ?? "";
}

/** The compact ask: the engine's hand-off, or the chat's own question typed back as a reply. */
export function handoffAsk(model: OrbViewModel): HandoffAsk {
  if (model.handoff)
    return {
      text: model.handoff.message,
      field: wantsTypedAnswer(model.handoff.message),
      confirm: model.handoff.confirm ?? "I'm done",
      placeholder: "Type the answer…",
    };
  return { text: model.ask, field: true, confirm: "Send", placeholder: "Type the answer…" };
}

function Handoff({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  const ask = handoffAsk(model);
  if (model.handoff)
    return <HandoffBar ask={ask} onDone={actions.handoffDone} onSkip={actions.handoffSkip} />;
  return (
    <HandoffBar
      ask={ask}
      onDone={(answer) => (answer ? actions.submit(answer) : undefined)}
      onSkip={actions.stop}
    />
  );
}

interface PromptKeys {
  draft: string;
  selected: number;
  matches: PaletteVerb[];
  setDraft(text: string): void;
  setSelected(index: number): void;
  prefill(text: string): void;
  pick(verb: PaletteVerb["verb"]): void;
  keyDown(event: KeyboardEvent<HTMLTextAreaElement>): void;
}

/** The field's draft, the `/` palette's choice, and what each key does. */
function usePromptKeys(model: OrbViewModel, actions: OrbViewActions): PromptKeys {
  const [draft, setDraft] = useState(model.draft ?? "");
  const [selected, setSelected] = useState(0);
  // The `/` verbs are for builders: Advanced → Developer mode (one switch, one setting).
  const [developer] = useDeveloperMode();
  const matches = developer ? paletteMatches(draft) : [];
  const prefill = (text: string): void => {
    const node = document.getElementById("prompt") as HTMLTextAreaElement | null;
    if (!node) return;
    node.value = text;
    setDraft(text);
    node.focus();
    node.setSelectionRange(text.length, text.length);
  };
  const pick = (verb: PaletteVerb["verb"]): void => {
    setSelected(0);
    prefill(verb === "teach" ? "" : verbPrefill(verb));
    if (verb === "teach") actions.toggleLearning();
  };
  const keys = { draft, selected, matches, setDraft, setSelected, prefill, pick };
  return { ...keys, keyDown: (event) => promptKey(event, keys, model, actions) };
}

function promptKey(
  event: KeyboardEvent<HTMLTextAreaElement>,
  keys: Omit<PromptKeys, "keyDown">,
  model: OrbViewModel,
  actions: OrbViewActions,
): void {
  const node = event.currentTarget;
  if (event.key === "Backspace" && !node.value && model.target) {
    event.preventDefault();
    return actions.removeTarget();
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") return paletteArrow(event, keys);
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
  // Handled here alone: never bubbles toward anything the page could see.
  event.preventDefault();
  event.stopPropagation();
  enter(node.value.trim(), event.metaKey || event.ctrlKey, keys, actions);
}

function paletteArrow(
  event: KeyboardEvent<HTMLTextAreaElement>,
  keys: Omit<PromptKeys, "keyDown">,
): void {
  const count = keys.matches.length;
  if (!count) return;
  event.preventDefault();
  keys.setSelected((keys.selected + (event.key === "ArrowDown" ? 1 : count - 1)) % count);
}

/** ⌘↵ promotes to the panel; ↵ picks the highlighted verb, else sends. */
function enter(
  text: string,
  promote: boolean,
  keys: Omit<PromptKeys, "keyDown">,
  actions: OrbViewActions,
): void {
  const verb = keys.matches[Math.min(keys.selected, keys.matches.length - 1)];
  if (promote) {
    keys.setDraft("");
    actions.draft?.("");
    return actions.promote(text || undefined);
  }
  if (verb) return keys.pick(verb.verb);
  if (!text) return;
  keys.setDraft("");
  actions.submit(text);
}

function Compose({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  const keys = usePromptKeys(model, actions);
  // The box opens with the caret in the field, so typing goes here and never scrolls the page.
  useEffect(() => {
    (document.getElementById("prompt") as HTMLTextAreaElement | null)?.focus();
  }, []);
  return (
    <>
      <ContextLead model={model} actions={actions} />
      {model.target && !model.busy ? (
        <InstantChips kind={model.target.kind} onPick={actions.instant} />
      ) : null}
      <div className="isl-input" data-warn={String(Boolean(model.notice))}>
        <AddTab model={model} actions={actions} />
        <textarea
          id="prompt"
          rows={1}
          placeholder={promptPlaceholder(model)}
          aria-label="Ask Graft"
          disabled={model.busy}
          defaultValue={model.draft ?? ""}
          onKeyDown={keys.keyDown}
          onInput={(event) => {
            keys.setDraft(event.currentTarget.value);
            actions.draft?.(event.currentTarget.value);
            keys.setSelected(0);
          }}
        />
        <Trail model={model} actions={actions} />
        <SendButton
          ready={Boolean(keys.draft.trim())}
          disabled={model.busy}
          onSend={() => enter(keys.draft.trim(), false, keys, actions)}
        />
      </div>
      <Notice text={model.notice} />
      <ModelMeta model={model} actions={actions} />
      {keys.matches.length > 0 && (
        <Palette draft={keys.draft} selected={keys.selected} onPick={keys.pick} />
      )}
      {model.learned ? <p className="isl-learned">{model.learned}</p> : null}
    </>
  );
}

/** The `@ site` context chips and the pointed-at element: a cap above the input row. */
function ContextLead({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement | null {
  if (!model.target && !model.context.length) return null;
  return (
    <div className="isl-context">
      {model.context.map((tab) => (
        <ContextChip key={tab.tabId} tab={tab} actions={actions} />
      ))}
      {model.target ? (
        <TargetChip
          target={model.target}
          onRemove={actions.removeTarget}
          onHover={actions.hoverTarget}
        />
      ) : null}
    </div>
  );
}

/** The leading + sits on the input's own centerline: no separate footer strip. */
function AddTab({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  return (
    <button
      type="button"
      className="isl-add"
      title="Add a tab"
      aria-label="Add a tab"
      aria-expanded={model.tabChoices !== null}
      onClick={actions.pickTabs}
    >
      <Glyph d={GLYPHS.add} />
    </button>
  );
}

/** Trailing controls on the same row as the field; the tab list wraps below it. */
function Trail({ model, actions }: { model: OrbViewModel; actions: OrbViewActions }): ReactElement {
  return (
    <>
      {islandState(model) === "compose" ? <PopOut onClick={() => actions.promote()} /> : null}
      {model.tabChoices && <TabChoices model={model} actions={actions} />}
    </>
  );
}

/**
 * The restored model row: ONE pill under the field — the selected model, its effort as an
 * inline suffix (`Gemini 4 Hydrogen · Medium`); effort itself is chosen from the model's
 * cascading submenu in the floating popover, never a second pill. Absent until the catalog
 * has loaded; the box never waits on it.
 */
function ModelMeta({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement | null {
  if (!model.models) return null;
  return (
    <div className="composer-meta orb-model-meta">
      <div className="pi-control" aria-label="Pi model">
        <PiModelPicker
          id="orb-model-picker"
          models={model.models}
          selected={model.model ?? null}
          disabled={!model.models.length}
          thinkingLevel={model.thinkingLevel ?? ""}
          onSelect={actions.selectModel}
          onSelectThinking={(chosen, level) => {
            actions.selectModel(chosen);
            actions.selectThinking(level);
          }}
          onManageModels={actions.openModels}
        />
      </div>
    </div>
  );
}

/** A failed send or a recovery line: its own full-width row under the field, so a long error
 * wraps inside the box instead of being cut at the popup's edge. */
function Notice({ text }: { text: string }): ReactElement | null {
  if (!text) return null;
  return (
    <p className="isl-notice" role="alert">
      {text}
    </p>
  );
}

function promptPlaceholder(model: OrbViewModel): string {
  if (model.chatId) return "Reply…";
  // Graft's own pages are never page context. Never an inventory count here.
  const host = model.context[0]?.host || model.host;
  return model.context.length && host ? `Ask about ${host}` : "Ask…";
}

/** A finished answer, in place: the question echoed, the answer (or the turn's error line), the
 * tabs it left open, and an inline hover-only Copy icon. */
function Answer({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement | null {
  const line = model.line;
  if (!line) return null;
  // A short answer shows whole here; a long one stays clamped, and ↗ opens the rest.
  const inPlace = answerFits(line.text);
  return (
    <>
      <div className="isl-echo">
        <span className="isl-echo-text">{model.asked ?? ""}</span>
        <PopOut onClick={actions.toSidePanel} />
      </div>
      {line.title ? (
        <p className="isl-error-line" role="alert">
          <span className="isl-error-title">{line.title}</span>
          {line.text && line.text !== line.title ? <span> · {line.text}</span> : null}
        </p>
      ) : (
        <AnswerInPlace
          text={line.text}
          onCopy={actions.copyAnswer}
          {...(inPlace ? {} : { clamp: true })}
        />
      )}
      <RunTabPills tabs={model.runTabs ?? []} onJump={actions.jumpToTab} />
    </>
  );
}

function ContextChip({ tab, actions }: { tab: OrbTab; actions: OrbViewActions }): ReactElement {
  return (
    <span className="isl-chip" title={tab.title}>
      <span className="isl-chip-label">
        <span className="isl-chip-at" aria-hidden="true">
          @{" "}
        </span>
        {tab.host || tab.title || "Tab"}
      </span>
      <button
        type="button"
        className="isl-chip-x"
        aria-label={`Remove ${tab.host || "this tab"}`}
        onClick={() => actions.removeContext(tab.tabId)}
      >
        ×
      </button>
    </span>
  );
}

/** Open tabs not already in the message, below the row (the box clips anything floating). */
function TabChoices({
  model,
  actions,
}: {
  model: OrbViewModel;
  actions: OrbViewActions;
}): ReactElement {
  const taken = new Set(model.context.map((tab) => tab.tabId));
  const tabs = (model.tabChoices ?? []).filter((tab) => !taken.has(tab.tabId));
  return (
    <ul className="isl-tabs" aria-label="Open tabs">
      {tabs.map((tab) => (
        <li key={tab.tabId}>
          <button type="button" title={tab.host} onClick={() => actions.addContext(tab.tabId)}>
            {tab.favIconUrl && /^https?:/.test(tab.favIconUrl) ? (
              <img src={tab.favIconUrl} alt="" referrerPolicy="no-referrer" />
            ) : (
              <i aria-hidden="true" />
            )}
            <span>{tab.title || tab.host}</span>
          </button>
        </li>
      ))}
      {!tabs.length && <li className="isl-tabs-empty">No other tabs open.</li>}
    </ul>
  );
}
