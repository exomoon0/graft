import { useRef, useState, type ReactElement } from "react";
import { copyTextToClipboard } from "./clipboard.js";
import { SidebarIcon } from "./sidebar-icons.js";

/** One chat's menu: its link. */
export function SidebarChatMenu({ chatId }: { chatId: string }): ReactElement {
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [copyLabel, setCopyLabel] = useState("Copy chat link");
  const toggle = (button: HTMLButtonElement): void => {
    const bounds = button.getBoundingClientRect();
    if (!menu.current) return;
    menu.current.style.left = `${Math.max(8, bounds.right - 200)}px`;
    menu.current.style.top = `${Math.min(bounds.bottom + 4, window.innerHeight - 110)}px`;
    menu.current.togglePopover();
  };
  return (
    <>
      <button
        type="button"
        aria-label="Chat options"
        aria-expanded={open}
        onClick={(event) => toggle(event.currentTarget)}
      >
        <SidebarIcon kind="more" />
      </button>
      <div
        ref={menu}
        popover="auto"
        className="sidebar-chat-menu"
        onToggle={(event) => setOpen(event.currentTarget.matches(":popover-open"))}
      >
        <MenuContent copyLabel={copyLabel} onCopy={() => void copyChatLink(chatId, setCopyLabel)} />
      </div>
    </>
  );
}

function MenuContent({ copyLabel, onCopy }: { copyLabel: string; onCopy(): void }): ReactElement {
  return (
    <>
      <button type="button" onClick={onCopy}>
        <SidebarIcon kind="copy" />
        {copyLabel}
      </button>
    </>
  );
}

async function copyChatLink(chatId: string, setLabel: (value: string) => void): Promise<void> {
  const link = new URL("sidepanel.html", window.location.href);
  link.searchParams.set("chatId", chatId);
  try {
    await copyTextToClipboard(link.href);
    setLabel("Copied");
  } catch {
    setLabel("Copy failed — try again");
  }
}
