import { associateComposerContext } from "./composer-context-association.js";
import { editComposerQueue, sendComposerCommand, messageOf } from "./composer-command.js";
import { type DaemonUiResponse } from "@graft/protocol";
import type { PiBrowserContextRecord } from "@graft/protocol";
import type { ChatComposerProps, ComposerAttachment, ComposerControls } from "@graft/ui";
import type { PiAttachmentDto } from "@graft/protocol";
import type { UiClient } from "./ui-client-core.js";
import { readComposerAttachment } from "./chat-composer-attachments.js";
import { submitComposerMessage } from "./chat-composer-submit.js";
import { ModelSignIn } from "./model-sign-in.js";

export class ChatComposerController {
  private client: UiClient | undefined;
  private disposed = false;
  private submitting = false;
  private projectName: string | null = null;
  private controls: ComposerControls | null = null;
  private controlsError: string | undefined;
  private attachments: ComposerAttachment[] = [];
  private editDraftInsertion: { id: number; text: string } | undefined;
  private editNotice: string | null = null;
  private editDraftId = 0;
  private browserContext: PiBrowserContextRecord | null = null;
  private readonly contextAssociations = new Map<string, Promise<void>>();
  private readonly modelSignIn = new ModelSignIn(
    async () => {
      await this.refreshControls();
      return Boolean(this.controls?.availableModels.length);
    },
    () => this.onChange(),
  );

  constructor(
    private readonly chatId: string,
    private readonly isRunning: () => boolean,
    private readonly onChange: () => void,
    private readonly onError: (message: string) => void,
    private readonly onBrowserContextConsumed: (contextId: string) => void,
    private readonly onBrowserContextStatus: (
      contextId: string,
      status: "current" | "stale" | "lost" | "offline",
    ) => Promise<void>,
  ) {}

  setProjectName(name: string | null): void {
    this.projectName = name;
  }

  // Typed UI commands (/new, /compact, ...) run here instead of reaching the model as text.
  private runCommand: (text: string) => boolean = () => false;
  setCommandHandler(handler: (text: string) => boolean): void {
    this.runCommand = handler;
  }
  private readonly send = (text: string, mode: "followUp" | "steer"): Promise<boolean> =>
    !this.attachments.length && this.runCommand(text.trim())
      ? Promise.resolve(true)
      : this.sendMessage(text, mode, true);

  setClient(client: UiClient): void {
    this.client = client;
    this.controls = null;
    this.controlsError = undefined;
    client.socket.addEventListener(
      "close",
      () => {
        if (this.client === client) {
          this.client = undefined;
          this.onChange();
        }
      },
      { once: true },
    );
    client.subscribe((message) => this.onDaemonMessage(message));
    if (this.browserContext) {
      this.contextAssociations.delete(this.browserContext.contextId);
      void this.ensureBrowserContextAttached(this.browserContext);
    }
    void this.refreshControls();
    this.onChange();
  }

  props(): ChatComposerProps {
    return {
      chatId: this.chatId,
      projectName: this.projectName,
      connected: this.client?.socket.readyState === WebSocket.OPEN,
      running: this.isRunning() || this.submitting,
      starting: this.submitting,
      controls: this.controls,
      controlsError: this.controlsError,
      modelLogin: this.modelSignIn.state,
      onManageModels: () => void this.modelSignIn.open(),
      attachments: this.attachments,
      ...(this.editDraftInsertion ? { editDraftInsertion: this.editDraftInsertion } : {}),
      editNotice: this.editNotice,
      browserContext: this.browserContext,
      onSend: this.send,
      onQueueAction: (mode, index, action, text) =>
        editComposerQueue(
          this.controls,
          this.chatId,
          mode,
          index,
          action,
          text,
          (request) => this.command(request),
          this.onError,
          () => this.refreshControls(),
        ),
      onReadDraftAttachments: (files) => Promise.all(files.map(readComposerAttachment)),
      onStart: async (text, model, thinking, files) => {
        this.submitting = true;
        this.onChange();
        try {
          await this.command({
            operation: "chat.model",
            payload: { chatId: this.chatId, provider: model.provider, id: model.id },
          });
          await this.command({
            operation: "chat.thinking",
            payload: { chatId: this.chatId, level: thinking },
          });
          this.attachments = [...files];
          return this.sendMessage(text, "followUp", true);
        } catch (error) {
          this.onError(messageOf(error));
          return false;
        } finally {
          this.submitting = false;
          this.onChange();
        }
      },
      onStop: () => void this.stop(),
      onModel: (value) => void this.changeModel(value),
      onThinking: (value) => void this.changeThinking(value),
      onAttach: (targetChatId, files) => void this.addAttachments(targetChatId, files),
      onRemoveAttachment: (index) => this.removeAttachment(index),
      onRemoveBrowserContext: () => this.removeBrowserContext(),
    };
  }

  close(): void {
    this.disposed = true;
    this.modelSignIn.dispose();
    this.client = undefined;
  }

  /** The page the `@ site` chip was taken from, if one is attached. */
  get browserContextUrl(): string | undefined {
    return this.browserContext?.url;
  }

  setBrowserContext(record: PiBrowserContextRecord | null): void {
    this.browserContext = record;
    if (record) void this.ensureBrowserContextAttached(record);
    this.onChange();
  }

  sendPrompt(text: string): Promise<boolean> {
    // A prompt Graft built from a page (a summary request) is not the user typing: it never
    // lifts a block.
    return this.sendMessage(text, "followUp", false);
  }

  /**
   * graft run --typed: types a prompt into the composer at a person's pace, for screen recordings,
   * then clears it as if sent. It never submits: the caller sends the prompt itself, so a typed
   * prompt never counts as the user's own.
   */
  async typeForCamera(text: string): Promise<void> {
    const show = (value: string) => {
      this.editDraftInsertion = { id: ++this.editDraftId, text: value };
      this.onChange();
    };
    const per = Math.min(55, 4200 / Math.max(1, text.length));
    for (let i = 1; i <= text.length; i++) {
      show(text.slice(0, i));
      // Slightly uneven keystrokes, a little longer after spaces and punctuation.
      const pause = /[\s,.?!]/.test(text[i - 1] ?? "") ? 1.6 : 0.7 + Math.random() * 0.6;
      await new Promise((resolve) => setTimeout(resolve, per * pause));
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
    show("");
  }

  loadEditDraft(
    text: string,
    attachments: readonly PiAttachmentDto[],
    notice: "text_attachments_remain_inline" | null,
  ): void {
    this.attachments = [...attachments];
    this.editDraftInsertion = { id: ++this.editDraftId, text };
    this.editNotice =
      notice === "text_attachments_remain_inline"
        ? "Text attachments from this message remain inline in the draft."
        : null;
    this.onChange();
  }

  private onDaemonMessage(message: DaemonUiResponse): void {
    if (
      message.kind === "chat.event" &&
      message.chatId === this.chatId &&
      message.event.event.kind === "queue-changed"
    )
      void this.refreshControls();
    if (message.kind === "command.settled" && message.chatId === this.chatId)
      void this.refreshControls();
  }

  private async sendMessage(
    text: string,
    mode: "followUp" | "steer",
    typedByUser: boolean,
  ): Promise<boolean> {
    const client = this.client;
    if (!text || !client) return false;
    const requestId = crypto.randomUUID();
    const wasRunning = this.isRunning();
    let browserContext = this.browserContext;
    if (browserContext && wasRunning) {
      this.onError("Wait for Pi to finish before sending the attached page context.");
      return false;
    }
    this.submitting = !wasRunning;
    this.onChange();
    try {
      if (browserContext) await this.ensureBrowserContextAttached(browserContext);
      browserContext = this.browserContext;
      const accepted = await submitComposerMessage({
        client,
        chatId: this.chatId,
        requestId,
        text,
        mode,
        wasRunning,
        attachments: this.attachments,
        browserContext,
        typedByUser,
        onError: this.onError,
      });
      if (!accepted) return false;
      this.attachments = [];
      this.editNotice = null;
      if (
        browserContext &&
        document.body.dataset.host !== "panel" &&
        this.browserContext?.contextId === browserContext.contextId
      ) {
        this.browserContext = null;
        this.onBrowserContextConsumed(browserContext.contextId);
      }
      this.onChange();
      return true;
    } catch (error) {
      this.onError(messageOf(error));
      return false;
    } finally {
      this.submitting = false;
      this.onChange();
    }
  }

  /** Files from outside the composer (an area capture), added like ones the user attached. */
  attachFiles(files: readonly File[]): Promise<void> {
    return this.addAttachments(this.chatId, files);
  }

  private async addAttachments(targetChatId: string, files: readonly File[]): Promise<void> {
    if (targetChatId !== this.chatId || !files.length) return;
    if (files.length + this.attachments.length > 3) {
      this.onError("Attach up to three files per message.");
      return;
    }
    try {
      const next = await Promise.all(files.map(readComposerAttachment));
      if (targetChatId !== this.chatId) return;
      if (
        [...this.attachments, ...next].reduce((sum, item) => sum + item.byteLength, 0) > 2_097_152
      )
        throw new Error("Combined attachment size exceeds 2 MiB.");
      this.attachments = [...this.attachments, ...next];
      this.onChange();
    } catch (error) {
      this.onError(messageOf(error));
    }
  }

  private removeAttachment(index: number): void {
    this.attachments = this.attachments.filter((_, position) => position !== index);
    this.onChange();
  }

  private removeBrowserContext(): void {
    const contextId = this.browserContext?.contextId;
    this.browserContext = null;
    if (contextId) this.onBrowserContextConsumed(contextId);
    this.onChange();
  }

  private async stop(): Promise<void> {
    try {
      await this.command({ operation: "chat.stop", payload: { chatId: this.chatId } });
    } catch (error) {
      this.onError(`Could not stop Pi · ${messageOf(error)}`);
    }
  }

  async refreshControls(): Promise<void> {
    if (!this.client || this.disposed) return;
    try {
      const response = await this.command({
        operation: "chat.controls",
        payload: { chatId: this.chatId },
      });
      if (response.kind !== "command.completed" || response.result.kind !== "chat.controls") return;
      this.controls = response.result.controls;
      this.controlsError = undefined;
      this.onChange();
    } catch (error) {
      // The composer keeps this, so a Chat whose model cannot start never sits on "Starting…".
      this.controlsError = messageOf(error);
      this.onError(`Pi settings unavailable · ${messageOf(error)}`);
      this.onChange();
    }
  }

  private async changeModel(model: ComposerControls["availableModels"][number]): Promise<void> {
    await this.changeControl(
      {
        operation: "chat.model",
        payload: { chatId: this.chatId, provider: model.provider, id: model.id },
      },
      "Pi could not change model",
    );
  }

  private async changeThinking(level: string): Promise<void> {
    if (!level) return;
    await this.changeControl(
      { operation: "chat.thinking", payload: { chatId: this.chatId, level } },
      "Pi could not change thinking level",
    );
  }

  private async changeControl(request: Record<string, unknown>, prefix: string): Promise<void> {
    try {
      await this.command(request);
      await this.refreshControls();
    } catch (error) {
      this.onError(`${prefix} · ${messageOf(error)}`);
      await this.refreshControls();
    }
  }

  private command(request: Record<string, unknown>): Promise<DaemonUiResponse> {
    return sendComposerCommand(this.client, request);
  }

  private ensureBrowserContextAttached(record: PiBrowserContextRecord): Promise<void> {
    if (!this.client) return Promise.resolve();
    return associateComposerContext(
      record,
      this.chatId,
      this.contextAssociations,
      (request) => this.command(request),
      this.onError,
      async (status) => {
        if (this.browserContext?.contextId === record.contextId) {
          this.browserContext = { ...this.browserContext, sourceStatus: status };
          this.onChange();
        }
        await this.onBrowserContextStatus(record.contextId, status);
      },
    );
  }
}
