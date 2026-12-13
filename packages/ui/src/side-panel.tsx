import { useEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import type { ChatCatalogItemDto, ProjectDto } from "@graft/protocol";
import { PickerChevron } from "./picker-chevron.js";
import { SidebarIcon } from "./sidebar-icons.js";
import { WaitingOnYou, type WaitingItem } from "./side-panel-waiting.js";

export interface SidePanelChat extends Pick<ChatCatalogItemDto, "chatId" | "title" | "updatedAt"> {
  /** A run is in flight. */
  running?: boolean;
  /** The run waits on the user. */
  waiting?: boolean;
}

export interface SidePanelProps {
  chats: readonly SidePanelChat[];
  selectedChatId: string;
  status: string;
  pickerOpen: boolean;
  chatFrameSrc: string;
  onTogglePicker(open: boolean): void;
  onSelect(chatId: string): void;
  onNew(): void;
  /** Opens (or focuses) the Manage tab: sites, skills, watches, settings. */
  onManage(): void;
  /** Hand-offs paused on the user in this browser ("Waiting on you"). */
  waiting?: readonly WaitingItem[];
  onOpenWaiting?(tabId: number): void;
  onDoneWaiting?(tabId: number): void;
  /** Projects a chat can be moved into; absent hides the bulk move. */
  projects?: readonly ProjectDto[];
  onDeleteChats?(chatIds: readonly string[]): void;
  onMoveChats?(chatIds: readonly string[], projectId: string | null): void;
}

/**
 * The switcher's name: `Graft` on a clean install, `New chat` with history but nothing chosen, and
 * the chat's title only once it has one of its own (never a phantom title on an idle panel).
 */
export function switcherLabel(
  chats: SidePanelProps["chats"],
  selected: SidePanelProps["chats"][number] | undefined,
): string {
  const title = selected?.title.trim();
  if (title && !/^new chat$/i.test(title)) return title;
  return chats.length ? "New chat" : "Graft";
}

export function SidePanel(props: SidePanelProps): ReactElement {
  const selected = props.chats.find((chat) => chat.chatId === props.selectedChatId);
  const header = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  usePickerBehavior(props.pickerOpen, props.onTogglePicker, header, trigger);
  return (
    <>
      <PanelHeader
        props={props}
        label={switcherLabel(props.chats, selected)}
        header={header}
        trigger={trigger}
      />
      <WaitingOnYou
        waiting={props.waiting ?? []}
        onOpen={(tabId) => props.onOpenWaiting?.(tabId)}
        onDone={(tabId) => props.onDoneWaiting?.(tabId)}
      />
      <p id="panel-status" role="status" aria-live="polite">
        {props.status}
      </p>
      {props.chatFrameSrc ? (
        <ChatFrame chatId={selected?.chatId ?? "new-chat"} src={props.chatFrameSrc} />
      ) : (
        <PanelEmpty />
      )}
    </>
  );
}

function usePickerBehavior(
  open: boolean,
  onToggle: (open: boolean) => void,
  header: RefObject<HTMLElement | null>,
  trigger: RefObject<HTMLButtonElement | null>,
): void {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (event.target instanceof Node && !header.current?.contains(event.target)) onToggle(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onToggle(false);
        trigger.current?.focus();
      }
    };
    const onBlur = () => onToggle(false);
    window.addEventListener("blur", onBlur);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
}

function PanelHeader({
  props,
  label,
  header,
  trigger,
}: {
  props: SidePanelProps;
  label: string;
  header: RefObject<HTMLElement | null>;
  trigger: RefObject<HTMLButtonElement | null>;
}): ReactElement {
  return (
    <header className="panel-header" ref={header}>
      <div className="picker-wrap">
        <button
          ref={trigger}
          id="chat-picker-trigger"
          type="button"
          aria-haspopup="dialog"
          aria-expanded={props.pickerOpen}
          aria-controls="chat-picker-menu"
          onClick={() => props.onTogglePicker(!props.pickerOpen)}
        >
          <span id="selected-chat-title">{label}</span>
          <PickerChevron />
        </button>
        <ChatState props={props} />
        {props.pickerOpen && <PickerMenu props={props} />}
      </div>
      <button
        id="panel-new-chat"
        className="panel-icon-button"
        type="button"
        aria-label="New chat"
        title="New chat"
        onClick={props.onNew}
      >
        <SidebarIcon kind="plus" />
      </button>
    </header>
  );
}

/** The selected chat's live state, in one crisp word. Nothing shows for an idle chat. */
function ChatState({ props }: { props: SidePanelProps }): ReactElement | null {
  const chat = props.chats.find((item) => item.chatId === props.selectedChatId);
  const word = !chat
    ? ""
    : chat.waiting
        ? "Waiting for you"
        : chat.running
          ? "Working"
          : "";
  if (!word) return null;
  const kind = chat?.waiting ? "waiting" : "working";
  return (
    <span className="panel-chat-state" data-kind={kind} role="status">
      {word}
    </span>
  );
}

function PickerMenu({ props }: { props: SidePanelProps }): ReactElement {
  const [selecting, setSelecting] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (chatId: string): void =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  const done = (): void => {
    setSelecting(false);
    setChosen(new Set());
  };
  return (
    <div id="chat-picker-menu" className="picker-menu" role="dialog" aria-label="Choose a Chat">
      <PickerOptions
        chats={props.chats}
        selectedId={props.selectedChatId}
        onSelect={props.onSelect}
        selecting={selecting}
        chosen={chosen}
        onToggle={toggle}
      />
      <div className="picker-bulk">
        {selecting ? (
          <BulkActions
            chosen={chosen}
            projects={props.projects ?? []}
            onDelete={(ids) => {
              props.onDeleteChats?.(ids);
              done();
            }}
            onMove={(ids, projectId) => {
              props.onMoveChats?.(ids, projectId);
              done();
            }}
            onCancel={done}
          />
        ) : (
          <button
            type="button"
            className="picker-select-toggle"
            onClick={() => setSelecting(true)}
            disabled={!props.chats.length || (!props.onDeleteChats && !props.onMoveChats)}
          >
            Select chats
          </button>
        )}
      </div>
      <hr className="picker-divider" />
      <button id="picker-manage" className="picker-manage" type="button" onClick={props.onManage}>
        Manage Graft <span aria-hidden="true">↗</span>
      </button>
    </div>
  );
}

function BulkActions({
  chosen,
  projects,
  onDelete,
  onMove,
  onCancel,
}: {
  chosen: ReadonlySet<string>;
  projects: readonly ProjectDto[];
  onDelete(ids: readonly string[]): void;
  onMove(ids: readonly string[], projectId: string | null): void;
  onCancel(): void;
}): ReactElement {
  const ids = [...chosen];
  const count = ids.length;
  return (
    <div className="picker-bulk-actions">
      <span className="picker-bulk-count">{count ? `${count} selected` : "Choose chats"}</span>
      <select
        aria-label="Move to project"
        disabled={!count || !onMove}
        defaultValue=""
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (!count || !value) return;
          onMove(ids, value === "none" ? null : value);
          event.currentTarget.value = "";
        }}
      >
        <option value="" disabled>
          Move to…
        </option>
        {projects.map((project) => (
          <option key={project.projectId} value={project.projectId}>
            {project.name}
          </option>
        ))}
        <option value="none">No project</option>
      </select>
      <button type="button" disabled={!count} onClick={() => onDelete(ids)}>
        Delete
      </button>
      <button type="button" className="quiet-button" onClick={onCancel}>
        Done
      </button>
    </div>
  );
}

function PickerOptions({
  chats,
  selectedId,
  onSelect,
  selecting,
  chosen,
  onToggle,
}: {
  chats: SidePanelProps["chats"];
  selectedId: string;
  onSelect(chatId: string): void;
  selecting?: boolean;
  chosen?: ReadonlySet<string>;
  onToggle?(chatId: string): void;
}): ReactElement {
  const groups = groupChatsByRecency(chats);
  return (
    <div id="chat-picker-list" className="picker-chat-list" role="listbox" aria-label="Chats">
      {groups.length ? (
        groups.map(({ label, chats: items }) => (
          <section key={label} className="picker-chat-group" role="group" aria-label={label}>
            <h3>{label}</h3>
            {items.map((chat) => {
              const state = chatStateWord(chat);
              return (
                <button
                  key={chat.chatId}
                  className="picker-chat-row"
                  type="button"
                  role="option"
                  data-chat-id={chat.chatId}
                  aria-selected={chat.chatId === selectedId}
                  onClick={() => (selecting ? onToggle?.(chat.chatId) : onSelect(chat.chatId))}
                >
                  {selecting && (
                    <span className="picker-bulk-check" aria-hidden="true">
                      {chosen?.has(chat.chatId) ? "✓" : ""}
                    </span>
                  )}
                  <span className="picker-chat-title">{chat.title}</span>
                  {state && <span className="picker-chat-state">{state}</span>}
                  <span className="picker-check" aria-hidden="true">
                    {!selecting && chat.chatId === selectedId ? "✓" : ""}
                  </span>
                </button>
              );
            })}
          </section>
        ))
      ) : (
        <p className="picker-empty">No chats yet</p>
      )}
    </div>
  );
}

function chatStateWord(chat: SidePanelChat): string {
  if (chat.waiting) return "Waiting";
  if (chat.running) return "Working";
  return "";
}

function groupChatsByRecency(
  chats: SidePanelProps["chats"],
  now = new Date(),
): Array<{ label: string; chats: SidePanelProps["chats"] }> {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).valueOf();
  const yesterday = today - 24 * 60 * 60 * 1000;
  const recentCutoff = today - 6 * 24 * 60 * 60 * 1000;
  const groups = new Map<string, Array<SidePanelProps["chats"][number]>>();
  const labels = ["Today", "Yesterday", "Previous 7 days", "Older"] as const;
  for (const chat of chats) {
    const timestamp = Date.parse(chat.updatedAt);
    const day = Number.isNaN(timestamp)
      ? Number.NEGATIVE_INFINITY
      : new Date(timestamp).setHours(0, 0, 0, 0);
    const label =
      day >= today
        ? labels[0]
        : day >= yesterday
          ? labels[1]
          : day >= recentCutoff
            ? labels[2]
            : labels[3];
    const group = groups.get(label) ?? [];
    group.push(chat);
    groups.set(label, group);
  }
  return labels.flatMap((label) => {
    const items = groups.get(label);
    return items?.length ? [{ label, chats: items }] : [];
  });
}

function ChatFrame({ chatId, src }: { chatId: string; src: string }): ReactElement {
  return <iframe key={chatId} id="chat-frame" title="Selected Graft Chat" src={src} />;
}

function PanelEmpty(): ReactElement {
  return (
    <section id="panel-empty" className="panel-empty">
      <div className="empty-mark" aria-hidden="true">
        a
      </div>
      <h1>Choose a Chat</h1>
      <p>Select a Chat above or start a new one. This Chat stays selected while you switch tabs.</p>
    </section>
  );
}
