// Screencast controller for remote-view: starts CDP Page.startScreencast in jpeg or webp,
// throttles frames to an adaptive FPS ceiling, keeps at most one latest pending frame while the
// viewer socket is backpressured (older pending frames are dropped as stale), acknowledges every
// CDP frame so the cast never stalls, and adapts quality, FPS and capture size down when frames
// are oversized or backpressured and back up after clean windows. Control messages bypass this
// queue entirely; the hub flushes the latest frame after control traffic.
import type { RemoteViewConfig } from "./remote-view-config.js";
import type { Session } from "./remote-view-types.js";

export type RemoteViewFrameFormat = "jpeg" | "webp";

export interface RemoteViewScreencastOptions {
  format: RemoteViewFrameFormat;
  quality: number;
  minQuality: number;
  maxWidth: number;
  maxHeight: number;
  minFps: number;
  maxFps: number;
  highWaterBytes: number;
  maxFrameBytes?: number;
  /** Extra envelope fields (epoch, target/viewport generations, frame sequence). */
  envelope?: () => Record<string, unknown>;
  now?: () => number;
}

export interface RemoteViewFrameSink {
  bufferedAmount(): number;
  send(message: Record<string, unknown>): boolean;
}

export interface RemoteViewFrameResult {
  /** The CDP session id that must be acknowledged, when present. */
  ackSessionId: unknown;
  sent: boolean;
  queued: boolean;
  dropped: "throttle" | "backpressure" | "invalid" | "oversized" | "stale" | undefined;
}

export interface RemoteViewScreencastStats {
  format: RemoteViewFrameFormat;
  quality: number;
  fps: number;
  scale: number;
  maxWidth: number;
  maxHeight: number;
  sent: number;
  dropped: number;
  staleDrops: number;
  backpressureDrops: number;
  sizeDrops: number;
  restarts: number;
  pending: boolean;
}

const ADAPT_WINDOW_MS = 1000;
const MAX_FRAME_DATA_LENGTH = 16 * 1024 * 1024;
const MAX_METADATA_NUMBER = 100_000;
const MIN_SCALE = 0.4;

interface PendingFrame {
  params: Record<string, unknown>;
  data: string;
  ackSessionId: unknown;
}

export class RemoteViewScreencast {
  private readonly now: () => number;
  private readonly format: RemoteViewFrameFormat;
  private readonly defaultQuality: number;
  private readonly minQuality: number;
  private readonly baseWidth: number;
  private readonly baseHeight: number;
  private readonly minFps: number;
  private readonly maxFps: number;
  private readonly highWaterBytes: number;
  private readonly maxFrameBytes: number;
  private readonly envelope: (() => Record<string, unknown>) | undefined;
  private readonly restart: ((params: Record<string, unknown>) => void) | undefined;
  private quality: number;
  private fps: number;
  private scale = 1;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private windowStart: number | undefined;
  private windowSent = 0;
  private windowBackpressure = 0;
  private windowOversized = 0;
  private cleanWindows = 0;
  private totalSent = 0;
  private totalDropped = 0;
  private totalStale = 0;
  private totalBackpressure = 0;
  private totalOversized = 0;
  private restarts = 0;
  /** Latest-frame queue: bounded to one entry; a newer frame replaces an older pending one. */
  private pending: PendingFrame | null = null;

  constructor(
    options: RemoteViewScreencastOptions,
    restart?: (params: Record<string, unknown>) => void,
  ) {
    this.now = options.now ?? (() => Date.now());
    this.format = options.format === "webp" ? "webp" : "jpeg";
    this.defaultQuality = clamp(options.quality, options.minQuality, 95);
    this.minQuality = clamp(options.minQuality, 10, this.defaultQuality);
    this.baseWidth = positiveInt(options.maxWidth) ?? 1600;
    this.baseHeight = positiveInt(options.maxHeight) ?? 1000;
    this.maxFps = Math.max(1, Math.round(options.maxFps));
    this.minFps = clamp(Math.round(options.minFps), 1, this.maxFps);
    this.highWaterBytes = Math.max(64 * 1024, Math.round(options.highWaterBytes));
    this.maxFrameBytes = Math.max(16 * 1024, Math.round(options.maxFrameBytes ?? 512 * 1024));
    this.envelope = options.envelope;
    this.quality = this.defaultQuality;
    this.fps = this.maxFps;
    this.restart = restart;
  }

  startParams(): Record<string, unknown> {
    return {
      format: this.format,
      quality: this.quality,
      maxWidth: Math.max(160, Math.round(this.baseWidth * this.scale)),
      maxHeight: Math.max(120, Math.round(this.baseHeight * this.scale)),
      everyNthFrame: 1,
    };
  }

  /** Clears adaptation and any pending frame (for example when the target tab changes). */
  reset(): void {
    this.quality = this.defaultQuality;
    this.fps = this.maxFps;
    this.scale = 1;
    this.lastSentAt = Number.NEGATIVE_INFINITY;
    this.windowStart = undefined;
    this.windowSent = 0;
    this.windowBackpressure = 0;
    this.windowOversized = 0;
    this.cleanWindows = 0;
    this.pending = null;
  }

  /** Drops only the queued frame, keeping adaptation (used when generations advance). */
  clearPending(): void {
    this.pending = null;
  }

  handleFrame(
    params: Record<string, unknown>,
    cdpSessionId: unknown,
    sink: RemoteViewFrameSink,
  ): RemoteViewFrameResult {
    const ackSessionId = params.sessionId ?? cdpSessionId;
    const now = this.now();
    if (this.windowStart === undefined) this.windowStart = now;
    const data = typeof params.data === "string" ? params.data : "";
    if (!data || data.length > MAX_FRAME_DATA_LENGTH) {
      this.totalDropped += 1;
      this.adapt(now);
      return { ackSessionId, sent: false, queued: false, dropped: "invalid" };
    }
    if (data.length > this.maxFrameBytes) {
      // Oversized frames are never forwarded; the controller shrinks quality and capture size.
      this.totalDropped += 1;
      this.totalOversized += 1;
      this.windowOversized += 1;
      this.adapt(now, true);
      return { ackSessionId, sent: false, queued: false, dropped: "oversized" };
    }
    const frame: PendingFrame = { params, data, ackSessionId };
    if (this.pending) {
      // Latest-frame queue is full: the older pending frame is stale and is replaced.
      this.totalDropped += 1;
      this.totalStale += 1;
      this.pending = frame;
      this.adapt(now);
      return { ackSessionId, sent: false, queued: true, dropped: "stale" };
    }
    if (sink.bufferedAmount() > this.highWaterBytes) {
      this.pending = frame;
      this.totalBackpressure += 1;
      this.totalDropped += 1;
      this.windowBackpressure += 1;
      this.adapt(now);
      return { ackSessionId, sent: false, queued: true, dropped: "backpressure" };
    }
    const minInterval = 1000 / this.fps;
    if (now - this.lastSentAt < minInterval) {
      this.totalDropped += 1;
      this.adapt(now);
      return { ackSessionId, sent: false, queued: false, dropped: "throttle" };
    }
    const sent = this.emit(frame, sink, now);
    if (!sent) {
      this.pending = frame;
      this.totalBackpressure += 1;
      this.totalDropped += 1;
      this.windowBackpressure += 1;
      this.adapt(now);
      return { ackSessionId, sent: false, queued: true, dropped: "backpressure" };
    }
    this.adapt(now);
    return { ackSessionId, sent: true, queued: false, dropped: undefined };
  }

  /** Sends the one pending latest frame when the socket has drained and the throttle allows. */
  flush(sink: RemoteViewFrameSink, now = this.now()): boolean {
    const frame = this.pending;
    if (!frame) return false;
    if (sink.bufferedAmount() > this.highWaterBytes) return false;
    if (now - this.lastSentAt < 1000 / this.fps) return false;
    if (!this.emit(frame, sink, now)) return false;
    this.pending = null;
    this.adapt(now);
    return true;
  }

  stats(): RemoteViewScreencastStats {
    return {
      format: this.format,
      quality: this.quality,
      fps: this.fps,
      scale: this.scale,
      maxWidth: Math.max(160, Math.round(this.baseWidth * this.scale)),
      maxHeight: Math.max(120, Math.round(this.baseHeight * this.scale)),
      sent: this.totalSent,
      dropped: this.totalDropped,
      staleDrops: this.totalStale,
      backpressureDrops: this.totalBackpressure,
      sizeDrops: this.totalOversized,
      restarts: this.restarts,
      pending: this.pending !== null,
    };
  }

  private emit(frame: PendingFrame, sink: RemoteViewFrameSink, now: number): boolean {
    const message: Record<string, unknown> = {
      type: "frame",
      format: this.format,
      data: frame.data,
      sessionId: frame.ackSessionId,
      metadata: safeMetadata(frame.params.metadata),
      ...(this.envelope ? this.envelope() : {}),
    };
    const sent = sink.send(message);
    if (!sent) return false;
    this.lastSentAt = now;
    this.windowSent += 1;
    this.totalSent += 1;
    return true;
  }

  private adapt(now: number, force = false): void {
    if (!force && !this.adaptDue(now)) return;
    if (this.windowStart === undefined) this.windowStart = now;
    const previous = { quality: this.quality, fps: this.fps, scale: this.scale };
    this.adjustWindow();
    this.windowStart = now;
    this.windowSent = 0;
    this.windowBackpressure = 0;
    this.windowOversized = 0;
    const changed =
      this.quality !== previous.quality ||
      this.fps !== previous.fps ||
      this.scale !== previous.scale;
    if (changed && this.restart) {
      this.restarts += 1;
      this.restart(this.startParams());
    }
  }

  private adaptDue(now: number): boolean {
    return this.windowStart !== undefined && now - this.windowStart >= ADAPT_WINDOW_MS;
  }

  private adjustWindow(): void {
    if (this.windowOversized > 0) return this.shrinkForLoad(true);
    if (this.windowBackpressure > 0) return this.shrinkForLoad(false);
    if (this.windowSent > 0) this.recover();
  }

  private shrinkForLoad(oversized: boolean): void {
    this.cleanWindows = 0;
    this.quality = Math.max(this.minQuality, this.quality - (oversized ? 15 : 10));
    this.fps = Math.max(this.minFps, this.fps - 3);
    if (oversized) this.scale = Math.max(MIN_SCALE, this.scale * 0.85);
  }

  private recover(): void {
    this.cleanWindows += 1;
    if (this.cleanWindows < 2) return;
    this.cleanWindows = 0;
    this.quality = Math.min(this.defaultQuality, this.quality + 5);
    this.fps = Math.min(this.maxFps, this.fps + 1);
    if (this.scale < 1) this.scale = Math.min(1, this.scale + 0.05);
  }
}

function safeMetadata(value: unknown): Record<string, number | undefined> {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const out: Record<string, number | undefined> = {};
  for (const key of [
    "timestamp",
    "deviceWidth",
    "deviceHeight",
    "deviceScaleFactor",
    "pageScaleFactor",
    "offsetTop",
    "offsetLeft",
    "scrollOffsetX",
    "scrollOffsetY",
  ]) {
    const item = source[key];
    if (typeof item === "number" && Number.isFinite(item) && Math.abs(item) <= MAX_METADATA_NUMBER)
      out[key] = item;
  }
  return out;
}

function clamp(value: number, min: number, max: number): number {
  const rounded = Math.round(value);
  return Math.min(max, Math.max(min, rounded));
}

function positiveInt(value: number): number | undefined {
  return Number.isFinite(value) && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function createSessionScreencast(
  config: RemoteViewConfig,
  now: () => number,
  envelope: () => Record<string, unknown>,
  restart: (params: Record<string, unknown>) => void,
): RemoteViewScreencast {
  return new RemoteViewScreencast(
    {
      format: config.format,
      quality: config.defaultQuality,
      minQuality: config.minQuality,
      maxWidth: config.maxWidth,
      maxHeight: config.maxHeight,
      minFps: config.minFps,
      maxFps: config.maxFps,
      highWaterBytes: config.highWaterBytes,
      maxFrameBytes: config.maxFrameBytes,
      now,
      envelope,
    },
    restart,
  );
}

export interface HubScreencastInput {
  config: RemoteViewConfig;
  now: () => number;
  epoch: () => string;
  session: () => Session | undefined;
  connected: (target: Session["target"]) => boolean;
  fire: (target: Session["target"], method: string, params: Record<string, unknown>) => void;
}

export function createHubScreencast(input: HubScreencastInput): RemoteViewScreencast {
  return createSessionScreencast(
    input.config,
    input.now,
    () => {
      const session = input.session();
      return session
        ? {
            epoch: input.epoch(),
            targetGen: session.targetGen,
            viewportGen: session.viewportGen,
            frameSeq: ++session.frameSeq,
          }
        : {};
    },
    (params) => {
      const session = input.session();
      if (session && session.casting && !session.locked && input.connected(session.target))
        input.fire(session.target, "Page.startScreencast", params);
    },
  );
}
