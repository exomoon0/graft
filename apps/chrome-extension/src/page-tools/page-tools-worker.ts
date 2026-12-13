import {
  reactPickMain,
  reactPickText,
  type ReactPick,
} from "@browserkit/engine/native-browser-fiber";
import { handTabContext } from "../browser-context-capture.js";
import { areaSelectMain, cropBox, type AreaRect } from "./area-select.js";

// Page tools, worker side: three ways to bring part of a page into the side panel composer.
//   React pick    hover a React component, click: its name, source file and props as context.
//   Translate     the selection (or the whole page) as context, with a translate prompt sent at once.
//   Area capture  drag a rectangle: a cropped screenshot attached to the composer.
// Each starts from the composer's + menu in the side panel.

export type PageTool = "react-pick" | "translate" | "capture-area";
export const AREA_CAPTURE_PREFIX = "graft-area-capture:";
const MAX_IMAGE_BYTES = 1_000_000;

const PAGE_TOOLS: PageTool[] = ["react-pick", "translate", "capture-area"];

const isWebPage = (url: string | undefined): boolean => /^https?:\/\//.test(url ?? "");

export function translatePrompt(selection: boolean, language = "English"): string {
  return selection
    ? `Translate the selected text into ${language}. Keep names, numbers and formatting; give only the translation.`
    : `Translate this page's main text into ${language}. Keep headings and lists; skip menus, ads and footers.`;
}

type WebTab = chrome.tabs.Tab & { id: number };

async function pickReact(tab: WebTab, ensure: () => Promise<unknown>): Promise<boolean> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: reactPickMain,
    args: [60_000],
  });
  const pick = result?.result as ReactPick | null | undefined;
  if (!pick) return false;
  return handTabContext(tab, ensure, reactPickText(pick));
}

async function translate(
  tab: WebTab,
  ensure: () => Promise<unknown>,
  selection?: string,
): Promise<boolean> {
  let text = selection?.trim() ?? "";
  if (!text) {
    const [result] = await chrome.scripting
      .executeScript({ target: { tabId: tab.id }, func: () => String(getSelection() ?? "") })
      .catch(() => []);
    text = String(result?.result ?? "").trim();
  }
  return handTabContext(tab, ensure, text || undefined, translatePrompt(Boolean(text)));
}

async function encode(canvas: OffscreenCanvas): Promise<Blob> {
  const png = await canvas.convertToBlob({ type: "image/png" });
  if (png.size <= MAX_IMAGE_BYTES) return png;
  for (const quality of [0.85, 0.7, 0.5]) {
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality });
    if (jpeg.size <= MAX_IMAGE_BYTES) return jpeg;
  }
  throw new Error("The captured area is too large to attach.");
}

async function dataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return `data:${blob.type};base64,${btoa(binary)}`;
}

async function captureArea(tab: WebTab): Promise<boolean> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: areaSelectMain,
    args: [60_000],
  });
  const rect = result?.result as AreaRect | null | undefined;
  if (!rect) return false;
  const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const bitmap = await createImageBitmap(await (await fetch(shot)).blob());
  const box = cropBox(rect, bitmap);
  const canvas = new OffscreenCanvas(box.sw, box.sh);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not crop the captured area.");
  context.drawImage(bitmap, box.sx, box.sy, box.sw, box.sh, 0, 0, box.sw, box.sh);
  const blob = await encode(canvas);
  await chrome.storage.session.set({
    [`${AREA_CAPTURE_PREFIX}${tab.windowId}`]: {
      dataUrl: await dataUrl(blob),
      name: `area-${new Date().toISOString().replace(/[:.]/g, "-")}.${blob.type === "image/png" ? "png" : "jpg"}`,
      url: tab.url ?? "",
      capturedAt: new Date().toISOString(),
    },
  });
  return true;
}

export async function runPageTool(
  tool: PageTool,
  tab: chrome.tabs.Tab,
  ensure: () => Promise<unknown>,
  selection?: string,
): Promise<boolean> {
  if (tab.id === undefined || !isWebPage(tab.url)) return false;
  const web = tab as WebTab;
  if (tool === "react-pick") return pickReact(web, ensure);
  if (tool === "translate") return translate(web, ensure, selection);
  return captureArea(web);
}

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

export function installPageTools(ensure: () => Promise<unknown>): void {
  // The composer's + menu (side panel, chat tab) asks through the page bridge.
  chrome.runtime.onMessage.addListener(
    (message: { kind?: unknown; tool?: unknown } | null, sender, reply) => {
      if (message?.kind !== "graft.native.page-tool" || sender.id !== chrome.runtime.id)
        return false;
      if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
      const tool = PAGE_TOOLS.find((item) => item === message.tool);
      if (!tool) return false;
      void activeTab()
        .then((tab) => (tab ? runPageTool(tool, tab, ensure) : Promise.resolve(false)))
        .then(
          (ok) => reply({ ok }),
          (error: unknown) =>
            reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        );
      return true;
    },
  );
}
