import { PageContextTray } from "./page-context-tray.js";
import { usePanelPage } from "./panel-page-chip.js";
import { ProjectChip } from "./project-chip.js";
import { QuietWait } from "./pending-work.js";
import {
  useHomeAttachments,
  HomeAttachmentPicker,
  HomeAttachmentList,
} from "./home-attachments.js";
import { useState, type FormEvent, type ReactElement, useEffect } from "react";
import type { PiModelCatalogDto } from "@graft/protocol";
import type { ComposerModel } from "./chat-composer.js";
import { PiModelPicker, PiThinkingPicker, modelKey } from "./pi-model-picker.js";
import { ConnectModelCard, type ModelLoginState } from "./connect-model-card.js";
import { NewUserWelcome, isWelcomeDone, markWelcomeDone } from "./new-user-welcome.js";
import { FirstRunSetup, setupChecks } from "./first-run-setup.js";
import { PromptField } from "./prompt-field.js";
import { ReadinessStrip } from "./readiness-strip.js";
import { platformName } from "./platform.js";
import type { NewTabHomeProps } from "./home-surface.js";

type HomeStartProps = Pick<
  NewTabHomeProps,
  "modelCatalog" | "modelLogin" | "onConnectModel" | "onAsk" | "onReadAttachments"
> & {
  projectName?: string | null;
  projectId?: string | null;
  browserContext?: import("@graft/protocol").PiBrowserContextRecord | null;
  onRemoveContext?(): void;
  chatId?: string;
  connected?: boolean;
  /** Optional Chrome flags the daemon saw missing; drives the quiet relaunch notice. */
  missingChromeFlags?: readonly string[] | undefined;
  /** One or two tasks drawn from the sites this person already visits (opt-in history). */
  historySuggestions?: readonly string[];
};

export function HomeStart({ props }: { props: HomeStartProps }): ReactElement {
  const panelPage = usePanelPage();
  const [query, setQuery] = useState("");
  useHomeSeed(setQuery);
  const files = useHomeAttachments(props.onReadAttachments);
  const selection = useHomeSelection(props.modelCatalog);
  const ask = (value: string): void => {
    if (selection.model)
      props.onAsk(value, selection.model, selection.thinkingLevel, files.attachments);
  };
  const tryExample = (text: string): void => {
    setQuery(text);
    focusQuery();
  };
  useHomeRun(ask, selection.model, selection.thinkingLevel);
  const needsModel = needsModelConnect(props);
  return (
    <section className="home-start" aria-label="Ask Graft">
      <p className="home-idle-line">Do anything on {pageHost(panelPage.record?.url)}</p>
      <FirstRun props={props} onSuggestion={tryExample} />
      <NewUserWelcome needsModel={needsModel} onExample={tryExample} />
      <ProjectChip name={props.projectName} projectId={props.projectId} />
      <PageContextTray
        chatId={props.chatId}
        primary={props.browserContext ?? panelPage.record}
        onRemove={() => {
          panelPage.remove();
          props.onRemoveContext?.();
        }}
      />
      <HomeAttachmentList state={files} />
      <HomePrompt
        contextId={props.chatId}
        query={query}
        onQuery={setQuery}
        canSubmit={Boolean(
          props.connected !== false && selection.model && selection.thinkingLevel && !files.loading,
        )}
        onSubmit={ask}
        onFiles={(items) => void files.add(items)}
      />
      <ReadinessStrip
        connected={props.connected}
        missingChromeFlags={props.missingChromeFlags}
        platform={platformName}
      />
      <HomeModelControls
        connected={props.connected}
        modelLogin={props.modelLogin}
        onConnectModel={props.onConnectModel}
        catalog={props.modelCatalog}
        model={selection.model}
        effort={selection.thinkingLevel}
        onModel={selection.setModel}
        onEffort={selection.setEffort}
      />
    </section>
  );
}

/** First-run checks and history suggestions, before the examples take over. */
function FirstRun({
  props,
  onSuggestion,
}: {
  props: HomeStartProps;
  onSuggestion(text: string): void;
}): ReactElement | null {
  if (isWelcomeDone()) return null;
  return (
    <FirstRunSetup
      checks={setupChecks({
        connected: props.connected,
        modelCount: props.modelCatalog?.models.length,
        missingChromeFlags: props.missingChromeFlags,
      })}
      suggestions={props.historySuggestions ?? []}
      onSuggestion={onSuggestion}
    />
  );
}

/** Home's ask box listens for this event once it is on screen. */
export function seedHomeQuery(text: string): void {
  requestAnimationFrame(() =>
    requestAnimationFrame(() =>
      window.dispatchEvent(new CustomEvent("graft.home.seed", { detail: text })),
    ),
  );
}

function useHomeSeed(setQuery: (value: string) => void): void {
  // The ⌘K palette puts a site action in the ask box ("graft.home.seed").
  useEffect(() => {
    const seed = (event: Event): void => {
      setQuery(String((event as CustomEvent<string>).detail ?? ""));
      focusQuery();
    };
    window.addEventListener("graft.home.seed", seed);
    return () => window.removeEventListener("graft.home.seed", seed);
  }, []);
}

/** The omnibox and other surfaces ask for a task to run at once, not just sit in the box. */
function useHomeRun(
  ask: (text: string) => void,
  model: ComposerModel | null,
  thinkingLevel: string,
): void {
  useEffect(() => {
    const run = (event: Event): void => {
      const text = String((event as CustomEvent<string>).detail ?? "").trim();
      if (!text || !model || !thinkingLevel) return;
      ask(text);
    };
    window.addEventListener("graft.home.run", run);
    return () => window.removeEventListener("graft.home.run", run);
  }, [model, thinkingLevel]);
}

function focusQuery(): void {
  requestAnimationFrame(() => document.getElementById("home-query")?.focus());
}

function useHomeSelection(catalog: PiModelCatalogDto | null) {
  const [modelSelection, setModelSelection] = useState("");
  const [effortSelections, setEffortSelections] = useState<Record<string, string>>({});
  const model =
    catalog?.models.find((candidate) => modelKey(candidate) === modelSelection) ??
    catalog?.models.find(
      (candidate) =>
        candidate.provider === catalog.defaultModel?.provider &&
        candidate.id === catalog.defaultModel?.id,
    ) ??
    null;
  const selectedEffort = model ? effortSelections[modelKey(model)] : undefined;
  const thinkingLevel = model
    ? selectedEffort && model.thinkingLevels.includes(selectedEffort)
      ? selectedEffort
      : model.defaultThinkingLevel
    : "";
  return {
    model,
    thinkingLevel,
    setModel: (value: ComposerModel) => setModelSelection(modelKey(value)),
    setEffort: (level: string) => {
      if (model) setEffortSelections((current) => ({ ...current, [modelKey(model)]: level }));
    },
  };
}

function HomePrompt({
  query,
  onQuery,
  canSubmit,
  onSubmit,
  onFiles,
  contextId,
}: {
  query: string;
  onQuery(value: string): void;
  canSubmit: boolean;
  onSubmit(value: string): void;
  onFiles(files: readonly File[]): void;
  contextId?: string | undefined;
}): ReactElement {
  // Any sent task, typed or picked, retires the first-run examples.
  const send = (): void => {
    if (!query.trim() || !canSubmit) return;
    markWelcomeDone();
    onSubmit(query.trim());
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    send();
  };
  return (
    <form id="home-form" className="home-query-form" onSubmit={submit}>
      <HomeAttachmentPicker onFiles={onFiles} contextId={contextId} />
      <PromptField
        multiline
        id="home-query"
        // The Manage tab never takes the keyboard on load; the side panel's start page does.
        autoFocus={inPanel()}
        value={query}
        placeholder="Ask Graft to do anything"
        ariaLabel="Ask Graft anything"
        onChange={onQuery}
        onFiles={onFiles}
        onEnter={send}
      />
      <button
        className="home-send-button"
        type="submit"
        aria-label="Ask Graft"
        disabled={!query.trim() || !canSubmit}
      >
        <svg viewBox="0 0 20 20" aria-hidden="true">
          <path d="M10 15V4m0 0L5.7 8.3M10 4l4.3 4.3" />
        </svg>
      </button>
    </form>
  );
}

function HomeModelControls({
  connected,
  modelLogin,
  onConnectModel,
  catalog,
  model,
  effort,
  onModel,
  onEffort,
}: {
  connected: boolean | undefined;
  modelLogin: ModelLoginState | undefined;
  onConnectModel: (() => void) | undefined;
  catalog: PiModelCatalogDto | null;
  model: ComposerModel | null;
  effort: string;
  onModel(value: ComposerModel): void;
  onEffort(value: string): void;
}): ReactElement {
  // While connecting, the swarm above the field is the only sign; this row stays empty.
  if (connected === false)
    return (
      <div className="home-model-controls" role="status">
        <span className="graft-sr">Connecting…</span>
      </div>
    );
  if (catalog && !catalog.models.length && onConnectModel)
    return <ConnectModelCard state={modelLogin ?? { waiting: false }} onConnect={onConnectModel} />;
  return (
    <>
      <HomePickers
        catalog={catalog}
        model={model}
        effort={effort}
        onModel={onModel}
        onEffort={onEffort}
        onConnectModel={onConnectModel}
      />
      {modelLogin?.error && (
        <div className="connect-model" role="alert">
          <div className="connect-model-body">
            <p className="connect-model-error">{modelLogin.error}</p>
          </div>
        </div>
      )}
    </>
  );
}

function HomePickers({
  catalog,
  model,
  effort,
  onModel,
  onEffort,
  onConnectModel,
}: {
  catalog: PiModelCatalogDto | null;
  model: ComposerModel | null;
  effort: string;
  onModel(value: ComposerModel): void;
  onEffort(value: string): void;
  onConnectModel: (() => void) | undefined;
}): ReactElement {
  return (
    <div className="home-model-controls" role="group" aria-label="Pi model and effort">
      <div className="home-model-control">
        {!catalog ? (
          <QuietWait label="Loading models…" />
        ) : (
          <PiModelPicker
            id="home-model-picker"
            models={catalog?.models ?? []}
            selected={model}
            disabled={!catalog?.models.length}
            onSelect={onModel}
            onManageModels={onConnectModel}
          />
        )}
      </div>
      <div className="home-model-control">
        {catalog && (
          <PiThinkingPicker
            id="home-thinking-picker"
            levels={model?.thinkingLevels ?? []}
            selected={effort}
            disabled={!model?.thinkingLevels.length}
            onSelect={onEffort}
          />
        )}
      </div>
    </div>
  );
}

function inPanel(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? "").get("host") === "panel";
}

/** `www.steam.com/app/1` → `steam.com`; a page Graft can't read is "the web". */
function pageHost(url: string | undefined): string {
  try {
    const host = new URL(url ?? "").hostname.replace(/^www\./, "");
    return host || "the web";
  } catch {
    return "the web";
  }
}

function needsModelConnect(props: HomeStartProps): boolean {
  return Boolean(props.modelCatalog && !props.modelCatalog.models.length && props.onConnectModel);
}
