import { useEffect, useRef, useState, type ReactElement } from "react";
import type { ProjectDto } from "@graft/protocol";
import { copyTextToClipboard } from "./clipboard.js";
import { SidebarIcon } from "./sidebar-icons.js";
import { requestProject } from "./project-requests.js";

/** One chat's menu: its link and the project it lives in. */
export function SidebarChatMenu({
  chatId,
  projectId,
}: {
  chatId: string;
  projectId?: string | null | undefined;
}): ReactElement {
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [copyLabel, setCopyLabel] = useState("Copy chat link");
  const { projects, move, moved } = useMoveToProject(chatId, projectId ?? null);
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
        <MenuContent
          copyLabel={copyLabel}
          onCopy={() => void copyChatLink(chatId, setCopyLabel)}
          projectId={projectId ?? null}
          projects={projects}
          moved={moved}
          onMove={(target) => void move(target)}
        />
      </div>
    </>
  );
}

function MenuContent({
  copyLabel,
  onCopy,
  projectId,
  projects,
  moved,
  onMove,
}: {
  copyLabel: string;
  onCopy(): void;
  projectId: string | null;
  projects: readonly ProjectDto[];
  moved: string | null;
  onMove(target: string | null): void;
}): ReactElement {
  return (
    <>
      <button type="button" onClick={onCopy}>
        <SidebarIcon kind="copy" />
        {copyLabel}
      </button>
      {projects.length > 0 && (
        <>
          <p className="sidebar-chat-menu-label">{moved ?? "Move to project"}</p>
          {projectId && (
            <button type="button" onClick={() => onMove(null)}>
              Remove from project
            </button>
          )}
          {projects
            .filter((project) => project.projectId !== projectId)
            .map((project) => (
              <button
                key={project.projectId}
                type="button"
                onClick={() => onMove(project.projectId)}
              >
                {project.name}
              </button>
            ))}
        </>
      )}
    </>
  );
}

function useMoveToProject(chatId: string, projectId: string | null) {
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  const [moved, setMoved] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(projectId);
  useEffect(() => {
    let active = true;
    void requestProject("project.list")
      .then((result) => {
        if (active) setProjects(result.projects ?? []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  const move = async (target: string | null): Promise<void> => {
    if (target === current) return;
    try {
      await requestProject("chat.update", { chatId, projectId: target });
      setCurrent(target);
      const name = projects.find((item) => item.projectId === target)?.name;
      setMoved(target ? `Moved to ${name ?? "project"}` : "Removed from project");
      window.dispatchEvent(new CustomEvent("graft.chats.changed"));
    } catch {
      setMoved("Could not move this chat");
    }
  };
  return { projects, move, moved };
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
