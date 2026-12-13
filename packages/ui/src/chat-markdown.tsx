import { remarkFileLinks } from "./remark-file-links.js";
import { FileLink, localFilePath } from "./file-links.js";
import remarkGfm from "remark-gfm";
import { useState, type ReactElement, type ReactNode, isValidElement } from "react";
import Markdown, { type Components } from "react-markdown";
import { copyTextToClipboard } from "./clipboard.js";
import { IMAGE_PATH, WorkspaceImage } from "./tool-images.js";

const baseComponents: Components = {
  a: ({ children, href }) =>
    href && localFilePath(href) ? (
      <FileLink path={localFilePath(href) ?? href}>{children}</FileLink>
    ) : href ? (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  table: ({ children }) => (
    <div className="markdown-table-wrap">
      <table>{children}</table>
    </div>
  ),
  code: ({ children, className }) =>
    !className && typeof children === "string" && localFilePath(children) ? (
      <FileLink path={children}>{children}</FileLink>
    ) : (
      <code className={className ? "markdown-block-code" : "markdown-inline-code"}>{children}</code>
    ),
  pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
  // Images stay thumbnails (several sit side by side); a click opens the full image, unless the
  // image is itself a link.
  img: ({ src, alt }) =>
    typeof src === "string" && localFilePath(src) && IMAGE_PATH.test(src) ? (
      <WorkspaceImage path={localFilePath(src) ?? src} alt={alt ?? ""} />
    ) : typeof src === "string" && src ? (
      <img
        className="markdown-image"
        src={src}
        alt={alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
        onClick={(event) => {
          if (!event.currentTarget.closest("a")) window.open(src, "_blank", "noreferrer");
        }}
      />
    ) : null,
};

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const TEXT_CONTAINERS = new Set(["p", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);
const WRAPPER_CONTAINERS = new Set(["blockquote", "ul", "ol"]);

function findLastTextTarget(node: HastNode): HastNode | null {
  const children = node.children;
  if (!children?.length) return null;
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (!child || child.type !== "element") continue;
    const tag = child.tagName ?? "";
    if (WRAPPER_CONTAINERS.has(tag)) return findLastTextTarget(child);
    if (TEXT_CONTAINERS.has(tag)) return findLastTextTarget(child) ?? child;
    return null;
  }
  return null;
}

function rehypeCopySlot(): (tree: HastNode) => void {
  return (tree: HastNode): void => {
    if (!tree.children?.length) return;
    const slot: HastNode = {
      type: "element",
      tagName: "span",
      properties: { dataGraftCopySlot: "true" },
      children: [],
    };
    const target = findLastTextTarget(tree);
    if (target) {
      target.children = [...(target.children ?? []), slot];
      return;
    }
    tree.children.push({
      type: "element",
      tagName: "div",
      properties: { className: ["message-copy-tail"] },
      children: [slot],
    });
  };
}

function markdownComponents(endAction: ReactNode | undefined): Components {
  if (!endAction) return baseComponents;
  return {
    ...baseComponents,
    span: (props) => {
      if ("data-graft-copy-slot" in props) return <>{endAction}</>;
      const domProps = { ...props };
      delete domProps.node;
      return <span {...domProps} />;
    },
  };
}

export function ChatMarkdown({
  text,
  endAction,
}: {
  text: string;
  endAction?: ReactNode | undefined;
}): ReactElement {
  return (
    <div className="message-markdown">
      <Markdown
        components={markdownComponents(endAction)}
        remarkPlugins={[remarkGfm, remarkFileLinks]}
        rehypePlugins={endAction ? [rehypeCopySlot] : []}
        urlTransform={(url) => localFilePath(url) || (/^(https?:|mailto:|#)/i.test(url) ? url : "")}
        skipHtml
      >
        {text}
      </Markdown>
    </div>
  );
}

function MarkdownCodeBlock({ children }: { children?: ReactNode }): ReactElement {
  const [copyState, setCopyState] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  const text = codeText(children);
  const className = codeClassName(children);
  const language = className?.match(/(?:^|\s)language-([\w+-]+)/)?.[1];
  const copy = async (): Promise<void> => {
    try {
      await copyTextToClipboard(text);
      setCopyState("Copied");
    } catch {
      setCopyState("Copy failed");
    }
  };
  return (
    <figure
      className="markdown-code-block"
      aria-label={language ? `${language} code` : "Code block"}
    >
      <figcaption>
        <span>{language ?? "Code"}</span>
        <button type="button" onClick={() => void copy()} aria-label="Copy code">
          {copyState}
        </button>
      </figcaption>
      <pre>
        <code>{text}</code>
      </pre>
    </figure>
  );
}

function codeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(codeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return codeText(node.props.children);
  return "";
}

function codeClassName(node: ReactNode): string | undefined {
  if (Array.isArray(node)) return node.map(codeClassName).find(Boolean);
  if (isValidElement<{ children?: ReactNode; className?: string }>(node))
    return node.props.className ?? codeClassName(node.props.children);
  return undefined;
}
