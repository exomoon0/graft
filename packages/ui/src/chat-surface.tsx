import type { ChatSummaryDto, PiUiSnapshotDto } from "@graft/protocol";
import { AnnotationProvider } from "./transcript-annotations.js";
import type { ReactElement } from "react";
import { invokePiCommand } from "./pi-native-command.js";
import { ChatNavigation } from "./chat-navigation.js";
import { ChatComposer, type ChatComposerProps } from "./chat-composer.js";
import { ChatTranscript } from "./chat-transcript.js";
import { LoadedResources, type LoadedResourcesState } from "./loaded-resources.js";
import type { AnswerOffer } from "./answer-lines.js";
import type { TranscriptRow } from "./transcript-model.js";
import { PiSessionPanel } from "./pi-session-panel.js";
import { ExtensionDialogs } from "./extension-dialogs.js";
import { pendingHandoff } from "./handoff-card.js";
import { ChatStatusLine } from "./chat-status-line.js";
import {
  ToolImageContext,
  WorkspaceImageContext,
  type ToolImageLoader,
  type WorkspaceImageLoader,
} from "./tool-images.js";

export interface ChatSurfaceProps {
  loadToolImage?: ToolImageLoader | undefined;
  loadWorkspaceImage?: WorkspaceImageLoader | undefined;
  developmentFixture: boolean;
  /** The orb's box: no start page, the transcript and a small composer only. */
  compact?: boolean | undefined;
  chatId: string;
  title: string;
  connection: { label: string; state: "connecting" | "connected" | "error" };
  missingChromeFlags?: readonly string[] | undefined;
  notice: string;
  onDismissNotice?(): void;
  /** A tab the user took over from the agent; the run waits until it is given back. */
  userControl?: { tabId: number } | null | undefined;
  onGiveBack?(tabId: number): void;
  rows: readonly TranscriptRow[];
  chats: readonly ChatSummaryDto[];
  /** Chats working right now, and those waiting for the user (the switcher's dots). */
  runningChatIds?: ReadonlySet<string> | undefined;
  needsChatIds?: ReadonlySet<string> | undefined;
  onRefreshChats?(): void;
  sidebarOpen: boolean;
  sidebarQuery: string;
  composer: ChatComposerProps;
  resourcesOpen: boolean;
  resources: LoadedResourcesState;
  piUi: PiUiSnapshotDto | null;
  piUiOpen: boolean;
  piUiBusy: boolean;
  onToggleSidebar(): void;
  onCloseSidebar(): void;
  onSidebarQuery(value: string): void;
  onSelectChat(chatId: string): void;
  transcriptActionsDisabled?: boolean;
  onEditMessage?(entryId: string): Promise<void> | void;
  onBranchMessage?(entryId: string): Promise<void> | void;
  onAnswerOffer?: ((offer: AnswerOffer) => void) | undefined;
  onAnswerWrong?: (() => void) | undefined;
  onNewChat(): void;
  onPinChat?(chat: ChatSummaryDto): void;
  onDeleteChat?(chat: ChatSummaryDto): void;
  onToggleResources(): void;
  onRefreshResources(): void;
  onTogglePiUi(): void;
  onRefreshPiUi(): void;
  onNavigateTree(entryId: string): void;
  onInsertCommand(invocation: string): void;
  onCompact(): void;
  onAnswerExtensionUi(requestId: string, value: string | boolean | null): void;
}

export function ChatSurface(props: ChatSurfaceProps): ReactElement {
  return (
    <div className="app-shell" data-chat-id={props.chatId} data-sidebar-open="false">
      <span id="connection-state" hidden data-state={props.connection.state}>
        {props.connection.label}
      </span>
      <ChatNavigation
        onNewChat={props.onNewChat}
        switcher={{
          chats: props.chats,
          currentChatId: props.chatId,
          running: props.runningChatIds,
          needs: props.needsChatIds,
          onSelect: props.onSelectChat,
          onOpen: props.onRefreshChats,
          shortcut: true,
          icon: true,
        }}
      />
      <ToolImageContext.Provider value={props.loadToolImage}>
        <WorkspaceImageContext.Provider value={props.loadWorkspaceImage}>
          <div className="chat-content-host">
            <AnnotationProvider key={props.chatId}>
              <ChatContent {...props} />
            </AnnotationProvider>
          </div>
        </WorkspaceImageContext.Provider>
      </ToolImageContext.Provider>
    </div>
  );
}

function ChatNotice({
  text,
  onDismiss,
}: {
  text: string;
  onDismiss?: (() => void) | undefined;
}): ReactElement {
  return (
    <div className="sync-notice" role="status" aria-live="polite" data-error="true">
      <span>{text}</span>
      {onDismiss && (
        <button type="button" aria-label="Dismiss message" onClick={onDismiss}>
          ×
        </button>
      )}
    </div>
  );
}

function ControlBar({
  tabId,
  onGiveBack,
}: {
  tabId: number;
  onGiveBack?: ((tabId: number) => void) | undefined;
}): ReactElement {
  return (
    <div className="control-bar" role="status" aria-live="polite">
      <span>You have control. The agent waits until you give it back.</span>
      <button type="button" onClick={() => onGiveBack?.(tabId)}>
        Give back
      </button>
    </div>
  );
}

/**
 * One owner per state: a pending hand-off is the transcript's card alone (no control banner
 * beside it), and a Chat that cannot start says so once, in the composer, never also up here.
 */
function ChatBanners(props: ChatSurfaceProps): ReactElement {
  const handoff = pendingHandoff(props.rows);
  const startError = Boolean(props.composer.controlsError && !props.composer.controls);
  return (
    <>
      {props.notice && !startError && (
        <ChatNotice text={props.notice} onDismiss={props.onDismissNotice} />
      )}
      {props.userControl && !handoff && (
        <ControlBar tabId={props.userControl.tabId} onGiveBack={props.onGiveBack} />
      )}
    </>
  );
}

function ChatContent(props: ChatSurfaceProps): ReactElement {
  return (
    <main className="chat-main">
      <ChatBanners {...props} />
      <ChatPiOverlays {...props} />
      {props.resourcesOpen ? (
        <LoadedResources
          chatTitle={props.title}
          state={props.resources}
          onRefresh={props.onRefreshResources}
          onReturn={props.onToggleResources}
        />
      ) : (
        <>
          <ChatConversation {...props} />
          <ChatFoot {...props} />
          <ChatQuestions {...props} />
          <ChatComposerArea {...props} />
        </>
      )}
    </main>
  );
}

/** The transcript, or the quiet placeholder while a chat has nothing to show yet. */
function ChatConversation(props: ChatSurfaceProps): ReactElement {
  if (showTranscript(props)) return <ChatTranscript {...transcriptProps(props)} />;
  if (props.compact) return <div className="transcript-wrap" />;
  return (
    <section className="welcome" aria-label="New Chat">
      <p>What would you like to work on?</p>
    </section>
  );
}

function transcriptProps(props: ChatSurfaceProps) {
  return {
    rows: props.rows,
    running: props.composer.running,
    starting: Boolean(props.composer.starting),
    connecting: Boolean(props.composer.connecting),
    preparing: Boolean(props.composer.preparing),
    actionsDisabled:
      Boolean(props.transcriptActionsDisabled) || props.composer.running || props.piUiBusy,
    ...(props.onEditMessage ? { onEditEntry: props.onEditMessage } : {}),
    ...(props.onBranchMessage ? { onBranchEntry: props.onBranchMessage } : {}),
    onAnswerOffer: props.onAnswerOffer,
    onAnswerWrong: props.onAnswerWrong,
    onRetry: (text: string) => void props.composer.onSend(text, "followUp", []),
  };
}

function ChatComposerArea(props: ChatSurfaceProps): ReactElement {
  const projectName =
    props.composer.projectName !== undefined
      ? props.composer.projectName
      : (props.chats.find((chat) => chat.chatId === props.chatId)?.projectId ?? null);
  return (
    <ChatComposer
      {...props.composer}
      projectName={projectName}
      onTogglePiUi={props.onTogglePiUi}
      piUiOpen={props.piUiOpen}
    />
  );
}

/** The quiet line above the composer: what is happening, how long, what it costs. */
function ChatFoot(props: ChatSurfaceProps): ReactElement {
  return (
    <ChatStatusLine
      rows={props.rows}
      model={props.composer.controls?.effectiveModel ?? null}
      running={props.composer.running}
      waiting={Boolean(pendingHandoff(props.rows))}
      failed={lastTurnFailed(props.rows)}
    />
  );
}

/** The last assistant message in the chat ended on an error: say so in words, quietly. */
function lastTurnFailed(rows: ChatSurfaceProps["rows"]): boolean {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind !== "entry") continue;
    const message = row.entry.message;
    if (!message || message.role !== "assistant") continue;
    return Boolean(message.errorMessage) && message.stopReason !== "aborted";
  }
  return false;
}

function ChatPiOverlays(props: ChatSurfaceProps): ReactElement | null {
  if (props.resourcesOpen) return null;
  return (
    <>
      {props.piUiOpen && (
        <PiSessionPanel
          snapshot={props.piUi}
          busy={props.piUiBusy}
          onRefresh={props.onRefreshPiUi}
          onClose={props.onTogglePiUi}
          onNavigate={props.onNavigateTree}
          onInsertCommand={(invocation) => {
            if (
              props.piUi?.slashCommands.find((command) => command.invocation === invocation)
                ?.kind === "builtin"
            )
              invokePiCommand(invocation, props);
            else props.onInsertCommand(invocation);
          }}
          onCompact={props.onCompact}
        />
      )}
      {props.piUi?.notices.map((item) => (
        <p key={item.noticeId} className="pi-extension-notice" role="status" data-type={item.type}>
          {item.message}
        </p>
      ))}
    </>
  );
}

/** Questions the agent is waiting on sit right above the composer, where the answer is typed. */
function ChatQuestions(props: ChatSurfaceProps): ReactElement {
  return (
    <>
      {props.piUi?.extensionDialogs.map((dialog) => (
        <ExtensionDialogs
          key={dialog.requestId}
          dialog={dialog}
          onAnswer={props.onAnswerExtensionUi}
        />
      ))}
    </>
  );
}

function showTranscript(props: ChatSurfaceProps): boolean {
  return Boolean(props.rows.length || props.composer.running);
}
