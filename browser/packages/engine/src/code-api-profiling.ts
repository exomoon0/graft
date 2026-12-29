// Compact, zero-dependency CDP profiling helpers for the browser_code `devtools` surface:
//   - Performance.getMetrics + Core Web Vitals (LCP, CLS, INP, TTFB, FCP)
//   - Bounded Tracing CPU / long-task timeline capture with clean stop/cleanup on error
//   - HeapProfiler / Memory JS heap summary + size-capped, redacted heap snapshot export
//
// All exported helper functions are self-contained so they can be both imported directly in
// unit tests and serialized into the browser_code realm via `profilingApi()`.

export interface CdpMetric {
  name: string;
  value: number;
}

export interface CoreWebVitals {
  lcp: number | null;
  cls: number | null;
  inp: number | null;
  ttfb: number | null;
  fcp: number | null;
}

export interface NavigationSummary {
  domContentLoaded: number | null;
  load: number | null;
  ttfb: number | null;
  transferSize: number | null;
  type: string | null;
  url: string | null;
}

export interface PerformanceSummary {
  jsHeapUsedBytes: number | null;
  jsHeapTotalBytes: number | null;
  nodes: number | null;
  documents: number | null;
  frames: number | null;
  layoutCount: number | null;
  recalcStyleCount: number | null;
  taskDurationMs: number | null;
  scriptDurationMs: number | null;
  layoutDurationMs: number | null;
}

export interface ParsedPerformanceMetrics {
  metrics: Record<string, number>;
  summary: PerformanceSummary;
  truncated: boolean;
}

export interface WebVitalsProbeResult {
  vitals: CoreWebVitals;
  navigation: NavigationSummary | null;
}

export interface LongTaskEntry {
  name: string;
  cat: string;
  durationMs: number;
  startMs: number;
  url?: string;
}

export interface TraceSummary {
  totalEvents: number;
  longTaskCount: number;
  totalLongTaskMs: number;
  maxLongTaskMs: number;
  topCategories: Array<{ category: string; count: number }>;
  longTasks: LongTaskEntry[];
}

export interface TraceCaptureResult {
  saved: string | null;
  events: number;
  droppedEvents: number;
  truncated: boolean;
  bytes: number;
  durationMs: number;
  summary: Omit<TraceSummary, "longTasks">;
  longTasks: LongTaskEntry[];
}

export interface HeapSummary {
  usedBytes: number | null;
  totalBytes: number | null;
  limitBytes: number | null;
  usedPct: number | null;
}

export interface DomCountersSummary {
  documents: number | null;
  nodes: number | null;
  jsEventListeners: number | null;
}

export interface MemoryProfileResult {
  heap: HeapSummary;
  dom: DomCountersSummary | null;
  metrics: Record<string, number>;
  gcCollected: boolean;
  snapshot: {
    saved: string;
    bytes: number;
    chunks: number;
    truncated: boolean;
    droppedChunks: number;
    redacted: boolean;
  } | null;
}

export const DEFAULT_METRICS_CAP = 100;
export const DEFAULT_TRACE_MAX_EVENTS = 50_000;
export const DEFAULT_TRACE_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HEAP_MAX_BYTES = 8 * 1024 * 1024;

/** Redacts tokens, JWTs, API keys, and secret query/header assignments inside free text. */
export function scrubProfileText(text: string): string {
  var value = String(text ?? "");
  var patterns = [
    /eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g,
    /\b(Bearer|Basic|Token)\s+[\w.~+/=-]{8,}/gi,
    /\b(sk|pk|rk)[-_](live|test|proj)?[-_]?[A-Za-z0-9]{16,}/g,
    /\bsk-[A-Za-z0-9_-]{15,}\b/g,
    /\bhf_[A-Za-z0-9]{15,}\b/g,
    /\bxai-[A-Za-z0-9]{15,}\b/g,
    /\b(gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bxox[abposr]-[\w-]{10,}/g,
    /\bAIza[\w-]{30,}/g,
  ];
  for (var pattern of patterns) value = value.replace(pattern, "[redacted]");
  return value.replace(
    /([?&;\s"']|^)((?:access_|refresh_|id_)?token|api[-_]?key|password|passwd|pwd|secret|session|sid|sig|auth|csrf|xsrf|cookie)=([^&;\s"']+)/gi,
    function (_m: string, lead: string, key: string) {
      return lead + key + "=[redacted]";
    },
  );
}

/** Redacts credentials, fragments, and secret-named query parameters from a URL string. */
export function scrubProfileUrl(rawUrl: string): string {
  var text = String(rawUrl ?? "");
  if (!text) return text;
  var secretParam =
    /(pass(word|wd)?|pwd|secret|token|auth|bearer|cookie|session|^sid$|csrf|xsrf|api[-_]?key|apikey|jwt|credential|private[-_]?key|signature|^sig$|otp|^code$|^key$|^state$)/i;
  try {
    var parsed = new URL(text);
    parsed.username = "";
    parsed.password = "";
    if (parsed.hash.length > 1) parsed.hash = "";
    for (var key of [...parsed.searchParams.keys()]) {
      if (secretParam.test(key)) parsed.searchParams.set(key, "[redacted]");
    }
    return scrubProfileText(parsed.href);
  } catch {
    return scrubProfileText(text);
  }
}

/** Deep-redacts secret-named fields and secret-looking strings in a bounded JSON-like value. */
export function scrubProfileValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return /^https?:\/\//i.test(value) ? scrubProfileUrl(value) : scrubProfileText(value);
  }
  if (!value || typeof value !== "object" || depth > 6) return value;
  var secretKey =
    /(pass(word|wd)?|pwd|secret|token|auth|bearer|cookie|session|sid$|csrf|xsrf|api[-_]?key|apikey|jwt|credential|private[-_]?key|signature|otp)/i;
  if (Array.isArray(value)) {
    var arr = [];
    var limit = Math.min(value.length, 200);
    for (var i = 0; i < limit; i++) arr.push(scrubProfileValue(value[i], depth + 1));
    return arr;
  }
  var out: Record<string, unknown> = {};
  var entries = Object.entries(value as Record<string, unknown>);
  var maxEntries = Math.min(entries.length, 200);
  for (var j = 0; j < maxEntries; j++) {
    var entry = entries[j];
    if (!entry) continue;
    var k = entry[0];
    var v = entry[1];
    out[k] =
      secretKey.test(k) && v !== null && v !== undefined && typeof v !== "object"
        ? "[redacted]"
        : scrubProfileValue(v, depth + 1);
  }
  return out;
}

/** Parses and bounds CDP `Performance.getMetrics` entries into a metrics map and summary. */
export function parsePerformanceMetrics(
  rawMetrics: readonly CdpMetric[] | undefined,
  maxEntries = 100,
): ParsedPerformanceMetrics {
  var list = Array.isArray(rawMetrics) ? rawMetrics : [];
  var cap = Math.min(Math.max(Number(maxEntries) || 100, 1), 500);
  var metrics: Record<string, number> = {};
  var count = 0;
  var truncated = false;
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item || typeof item.name !== "string") continue;
    var num = Number(item.value);
    if (!Number.isFinite(num)) continue;
    if (count >= cap) {
      truncated = true;
      break;
    }
    metrics[item.name] = num;
    count += 1;
  }
  var toMs = (sec: number | undefined): number | null =>
    typeof sec === "number" && Number.isFinite(sec) ? Math.round(sec * 1000 * 100) / 100 : null;
  var toInt = (val: number | undefined): number | null =>
    typeof val === "number" && Number.isFinite(val) ? Math.round(val) : null;
  return {
    metrics,
    summary: {
      jsHeapUsedBytes: toInt(metrics.JSHeapUsedSize),
      jsHeapTotalBytes: toInt(metrics.JSHeapTotalSize),
      nodes: toInt(metrics.Nodes),
      documents: toInt(metrics.Documents),
      frames: toInt(metrics.Frames),
      layoutCount: toInt(metrics.LayoutCount),
      recalcStyleCount: toInt(metrics.RecalcStyleCount),
      taskDurationMs: toMs(metrics.TaskDuration),
      scriptDurationMs: toMs(metrics.ScriptDuration),
      layoutDurationMs: toMs(metrics.LayoutDuration),
    },
    truncated,
  };
}

/** Self-contained page probe that collects buffered Core Web Vitals and navigation timings. */
export function collectWebVitalsProbe(): WebVitalsProbeResult {
  var roundMs = function (n: unknown): number | null {
    var v = Number(n);
    return Number.isFinite(v) && v >= 0 ? Math.round(v * 10) / 10 : null;
  };
  var safeEntries = function (type: string): Array<Record<string, unknown>> {
    try {
      return Array.from(performance.getEntriesByType(type) || []) as unknown as Array<
        Record<string, unknown>
      >;
    } catch {
      return [];
    }
  };
  var lcpEntries = safeEntries("largest-contentful-paint");
  var lcpLast = lcpEntries.length ? lcpEntries[lcpEntries.length - 1] : null;
  var lcp = lcpLast ? roundMs(lcpLast.renderTime || lcpLast.loadTime || lcpLast.startTime) : null;

  var clsTotal = 0;
  var clsSaw = false;
  var shiftEntries = safeEntries("layout-shift");
  for (var i = 0; i < shiftEntries.length; i++) {
    var shift = shiftEntries[i];
    if (shift && !shift.hadRecentInput && typeof shift.value === "number") {
      clsTotal += shift.value;
      clsSaw = true;
    }
  }
  var cls = clsSaw ? Math.round(clsTotal * 10000) / 10000 : null;

  var inp: number | null = null;
  var eventEntries = safeEntries("event");
  var maxInteraction = -1;
  for (var j = 0; j < eventEntries.length; j++) {
    var ev = eventEntries[j];
    if (
      ev &&
      Number(ev.interactionId) > 0 &&
      typeof ev.duration === "number" &&
      ev.duration > maxInteraction
    ) {
      maxInteraction = ev.duration;
    }
  }
  if (maxInteraction >= 0) {
    inp = roundMs(maxInteraction);
  } else {
    var fiEntries = safeEntries("first-input");
    var fi = fiEntries[0];
    if (fi && typeof fi.duration === "number") {
      inp = roundMs(fi.duration);
    }
  }

  var fcp: number | null = null;
  var paintEntries = safeEntries("paint");
  for (var paint of paintEntries) {
    if (paint && paint.name === "first-contentful-paint") {
      fcp = roundMs(paint.startTime);
      break;
    }
  }

  var navEntries = safeEntries("navigation");
  var nav = navEntries.length ? navEntries[0] : null;
  var ttfb = nav
    ? roundMs(
        typeof nav.responseStart === "number" && typeof nav.requestStart === "number"
          ? Math.max(0, nav.responseStart - nav.requestStart)
          : nav.responseStart,
      )
    : null;
  var navigation: NavigationSummary | null = nav
    ? {
        domContentLoaded:
          typeof nav.domContentLoadedEventEnd === "number"
            ? Math.round(nav.domContentLoadedEventEnd)
            : null,
        load: typeof nav.loadEventEnd === "number" ? Math.round(nav.loadEventEnd) : null,
        ttfb: typeof nav.responseStart === "number" ? Math.round(nav.responseStart) : null,
        transferSize: typeof nav.transferSize === "number" ? Math.round(nav.transferSize) : null,
        type: typeof nav.type === "string" ? nav.type : null,
        url: typeof nav.name === "string" ? nav.name : null,
      }
    : null;

  return {
    vitals: { lcp, cls, inp, ttfb, fcp },
    navigation,
  };
}

/** Summarizes trace events, extracting top categories and long tasks above `thresholdMs`. */
export function summarizeTraceEvents(
  events: readonly Record<string, unknown>[],
  options: {
    thresholdMs?: number;
    topLongTasks?: number;
    scrub?: (v: string) => string;
    scrubUrl?: (v: string) => string;
  } = {},
): TraceSummary {
  var thresholdMs =
    typeof options.thresholdMs === "number" && Number.isFinite(options.thresholdMs)
      ? Math.max(0, options.thresholdMs)
      : 50;
  var topLimit = Math.min(Math.max(Number(options.topLongTasks) || 10, 1), 50);
  var cleanText =
    typeof options.scrub === "function" ? options.scrub : (s: string) => String(s ?? "");
  var cleanUrl =
    typeof options.scrubUrl === "function" ? options.scrubUrl : (s: string) => String(s ?? "");
  var categoryCounts = new Map<string, number>();
  var longTasks: LongTaskEntry[] = [];
  var totalLongTaskMs = 0;
  var maxLongTaskMs = 0;
  var list = Array.isArray(events) ? events : [];
  for (var i = 0; i < list.length; i++) {
    var ev = list[i];
    if (!ev || typeof ev !== "object") continue;
    var cat = typeof ev.cat === "string" && ev.cat ? ev.cat : "uncategorized";
    var primaryCat = cat.split(",")[0] || cat;
    categoryCounts.set(primaryCat, (categoryCounts.get(primaryCat) || 0) + 1);
    var durUs = Number(ev.dur);
    if (!Number.isFinite(durUs) || durUs <= 0) continue;
    var durMs = durUs / 1000;
    if (durMs < thresholdMs) continue;
    totalLongTaskMs += durMs;
    if (durMs > maxLongTaskMs) maxLongTaskMs = durMs;
    var args = ev.args && typeof ev.args === "object" ? (ev.args as Record<string, unknown>) : null;
    var data =
      args && args.data && typeof args.data === "object"
        ? (args.data as Record<string, unknown>)
        : null;
    var rawUrl = data && typeof data.url === "string" ? data.url : undefined;
    var entry: LongTaskEntry = {
      name: cleanText(typeof ev.name === "string" ? ev.name : "unknown").slice(0, 160),
      cat: cleanText(primaryCat).slice(0, 80),
      durationMs: Math.round(durMs * 100) / 100,
      startMs: Number.isFinite(Number(ev.ts)) ? Math.round((Number(ev.ts) / 1000) * 100) / 100 : 0,
    };
    if (rawUrl) entry.url = cleanUrl(rawUrl).slice(0, 300);
    longTasks.push(entry);
  }
  longTasks.sort((a, b) => b.durationMs - a.durationMs);
  var topCategories = [...categoryCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([category, count]) => ({ category: cleanText(category).slice(0, 80), count }));
  return {
    totalEvents: list.length,
    longTaskCount: longTasks.length,
    totalLongTaskMs: Math.round(totalLongTaskMs * 100) / 100,
    maxLongTaskMs: Math.round(maxLongTaskMs * 100) / 100,
    topCategories,
    longTasks: longTasks.slice(0, topLimit),
  };
}

/** Formats trace events as JSON capped at `maxBytes`, dropping tail events cleanly when needed. */
export function serializeBoundedTrace(
  events: readonly Record<string, unknown>[],
  maxBytes: number,
  scrubVal?: (v: unknown) => unknown,
): { json: string; bytes: number; included: number; truncated: boolean } {
  var cap = Math.min(Math.max(Number(maxBytes) || 8 * 1024 * 1024, 256), 32 * 1024 * 1024);
  var list = Array.isArray(events) ? events : [];
  var clean = typeof scrubVal === "function" ? scrubVal : (v: unknown) => v;
  var header = '{"traceEvents":[';
  var footer = "]}";
  var parts: string[] = [];
  var size = header.length + footer.length;
  var truncated = false;
  for (var i = 0; i < list.length; i++) {
    var ev = list[i];
    var scrubbed =
      ev && typeof ev === "object" && "args" in ev
        ? Object.assign({}, ev, { args: clean((ev as Record<string, unknown>).args) })
        : ev;
    var encoded = JSON.stringify(scrubbed);
    var delta = encoded.length + (parts.length > 0 ? 1 : 0);
    if (size + delta > cap) {
      truncated = true;
      break;
    }
    parts.push(encoded);
    size += delta;
  }
  var json = header + parts.join(",") + footer;
  return { json, bytes: json.length, included: parts.length, truncated };
}

/** Builds a bounded, redacted heap snapshot payload from streamed CDP chunks. */
export function buildBoundedHeapSnapshot(
  chunks: readonly string[],
  maxBytes: number,
  scrub?: (s: string) => string,
): {
  data: string;
  bytes: number;
  chunks: number;
  truncated: boolean;
  droppedChunks: number;
  redacted: boolean;
} {
  var cap = Math.min(Math.max(Number(maxBytes) || 8 * 1024 * 1024, 256), 32 * 1024 * 1024);
  var list = Array.isArray(chunks) ? chunks : [];
  var clean = typeof scrub === "function" ? scrub : (s: string) => String(s ?? "");
  var out: string[] = [];
  var bytes = 0;
  var truncated = false;
  var droppedChunks = 0;
  var redacted = false;
  for (var i = 0; i < list.length; i++) {
    var raw = String(list[i] ?? "");
    var scrubbed = clean(raw);
    if (scrubbed !== raw) redacted = true;
    if (bytes + scrubbed.length > cap) {
      truncated = true;
      var remaining = cap - bytes;
      if (remaining > 0 && out.length === 0) {
        out.push(scrubbed.slice(0, remaining));
        bytes += remaining;
      }
      droppedChunks += list.length - i;
      break;
    }
    out.push(scrubbed);
    bytes += scrubbed.length;
  }
  return {
    data: out.join(""),
    bytes,
    chunks: out.length,
    truncated,
    droppedChunks,
    redacted,
  };
}

/** Summarizes heap and DOM counters from CDP `Performance.getMetrics` and `Memory.getDOMCounters`. */
export function summarizeMemory(
  parsed: ParsedPerformanceMetrics,
  domCounters?: { documents?: number; nodes?: number; jsEventListeners?: number } | null,
  heapLimitBytes?: number | null,
): { heap: HeapSummary; dom: DomCountersSummary | null; metrics: Record<string, number> } {
  var usedBytes = parsed.summary.jsHeapUsedBytes;
  var totalBytes = parsed.summary.jsHeapTotalBytes;
  var limitBytes =
    typeof heapLimitBytes === "number" && Number.isFinite(heapLimitBytes) && heapLimitBytes > 0
      ? Math.round(heapLimitBytes)
      : null;
  var denom = limitBytes || totalBytes;
  var usedPct =
    usedBytes !== null && denom !== null && denom > 0
      ? Math.round((usedBytes / denom) * 1000) / 10
      : null;
  var dom: DomCountersSummary | null =
    domCounters && typeof domCounters === "object"
      ? {
          documents: Number.isFinite(Number(domCounters.documents))
            ? Math.round(Number(domCounters.documents))
            : null,
          nodes: Number.isFinite(Number(domCounters.nodes))
            ? Math.round(Number(domCounters.nodes))
            : null,
          jsEventListeners: Number.isFinite(Number(domCounters.jsEventListeners))
            ? Math.round(Number(domCounters.jsEventListeners))
            : null,
        }
      : null;
  var memoryKeys = [
    "JSHeapUsedSize",
    "JSHeapTotalSize",
    "ArrayBufferContentsSize",
    "Nodes",
    "Documents",
    "Frames",
    "JSEventListeners",
    "LayoutObjects",
    "MediaKeySessions",
    "Resources",
    "ContextLifecycleStateObservers",
  ];
  var metrics: Record<string, number> = {};
  for (var key of memoryKeys) {
    var metricValue = parsed.metrics[key];
    if (metricValue !== undefined) metrics[key] = metricValue;
  }
  return {
    heap: { usedBytes, totalBytes, limitBytes, usedPct },
    dom,
    metrics,
  };
}

/** Sandbox helpers appended to the page surface for DevTools profiling. */
export function profilingApi(): string {
  return `
var __scrubProfileText = ${scrubProfileText.toString()};
var __scrubProfileUrl = ${scrubProfileUrl.toString()};
var __scrubProfileValue = ${scrubProfileValue.toString()};
var __parsePerformanceMetrics = ${parsePerformanceMetrics.toString()};
var __collectWebVitalsProbe = ${collectWebVitalsProbe.toString()};
var __summarizeTraceEvents = ${summarizeTraceEvents.toString()};
var __serializeBoundedTrace = ${serializeBoundedTrace.toString()};
var __buildBoundedHeapSnapshot = ${buildBoundedHeapSnapshot.toString()};
var __summarizeMemory = ${summarizeMemory.toString()};
async function __profilePerformance(page, options = {}) {
  await page.cdp('Performance.enable', {});
  var raw = await page.cdp('Performance.getMetrics', {});
  var parsed = __parsePerformanceMetrics(raw && raw.metrics, options.maxMetrics || ${DEFAULT_METRICS_CAP});
  var vitals = { lcp: null, cls: null, inp: null, ttfb: null, fcp: null };
  var navigation = null;
  if (options.vitals !== false) {
    var probe = await page.evaluate(__collectWebVitalsProbe);
    if (probe && probe.vitals) vitals = probe.vitals;
    if (probe && probe.navigation) {
      navigation = Object.assign({}, probe.navigation, {
        url: probe.navigation.url ? __scrubProfileUrl(probe.navigation.url) : null,
      });
    }
  }
  return {
    metrics: parsed.metrics,
    summary: parsed.summary,
    vitals,
    navigation,
    truncated: parsed.truncated,
  };
}
async function __profileTrace(page, artifact, sleep, options = {}) {
  var seconds = Math.min(Math.max(Number(options.seconds) || 2, 0.5), 30);
  var maxEvents = Math.min(Math.max(Number(options.maxEvents) || ${DEFAULT_TRACE_MAX_EVENTS}, 100), 200000);
  var maxBytes = Math.min(Math.max(Number(options.maxBytes) || ${DEFAULT_TRACE_MAX_BYTES}, 1024), 32 * 1024 * 1024);
  var save = options.save !== false;
  var events = [];
  var droppedEvents = 0;
  var complete;
  var done = new Promise(function (resolve) { complete = resolve; });
  var data = null;
  var finished = null;
  var started = false;
  var startAt = Date.now();
  try {
    // One subscription is set up at a time: two concurrent subscribe steps for the same tab
    // reach Chrome out of order and the second is rejected as a claim conflict.
    data = page.onCdp('Tracing.dataCollected', function (params) {
      var batch = (params && params.value) || [];
      for (var i = 0; i < batch.length; i++) {
        if (events.length >= maxEvents) {
          droppedEvents += 1;
          continue;
        }
        events.push(batch[i]);
      }
    });
    await data.ready;
    finished = page.onCdp('Tracing.tracingComplete', function () { complete(); });
    await finished.ready;
    await page.cdp('Tracing.start', {
      categories: options.categories || 'devtools.timeline,v8,blink.user_timing,loading',
      transferMode: 'ReportEvents',
    });
    started = true;
    await sleep(seconds * 1000);
    await page.cdp('Tracing.end', {});
    started = false;
    await Promise.race([done, sleep(10000)]);
  } finally {
    if (started) {
      try { await Promise.race([page.cdp('Tracing.end', {}), sleep(3000)]); } catch {}
    }
    if (data) { try { await data.stop(); } catch {} }
    if (finished) { try { await finished.stop(); } catch {} }
  }
  var summary = __summarizeTraceEvents(events, {
    thresholdMs: options.longTaskThresholdMs,
    topLongTasks: options.topLongTasks,
    scrub: __scrubProfileText,
    scrubUrl: __scrubProfileUrl,
  });
  var saved = null;
  var bytes = 0;
  var truncated = droppedEvents > 0;
  if (save) {
    var serialized = __serializeBoundedTrace(events, maxBytes, __scrubProfileValue);
    bytes = serialized.bytes;
    truncated = truncated || serialized.truncated;
    saved = String(options.out || ('traces/trace-' + Date.now() + '.json'));
    await artifact(saved, serialized.json);
  }
  return {
    saved,
    events: events.length,
    droppedEvents,
    truncated,
    bytes,
    durationMs: Date.now() - startAt,
    summary: {
      totalEvents: summary.totalEvents,
      longTaskCount: summary.longTaskCount,
      totalLongTaskMs: summary.totalLongTaskMs,
      maxLongTaskMs: summary.maxLongTaskMs,
      topCategories: summary.topCategories,
    },
    longTasks: summary.longTasks,
  };
}
async function __profileMemory(page, artifact, options = {}) {
  var gcCollected = false;
  if (options.gc === true) {
    await page.cdp('HeapProfiler.enable', {});
    await page.cdp('HeapProfiler.collectGarbage', {});
    gcCollected = true;
  }
  await page.cdp('Performance.enable', {});
  var raw = await page.cdp('Performance.getMetrics', {});
  var parsed = __parsePerformanceMetrics(raw && raw.metrics, options.maxMetrics || ${DEFAULT_METRICS_CAP});
  var domCounters = null;
  try {
    domCounters = await page.cdp('Memory.getDOMCounters', {});
  } catch {}
  var heapLimitBytes = null;
  try {
    var memInfo = await page.evaluate(function () {
      var m = performance && performance.memory;
      return m && typeof m.jsHeapSizeLimit === 'number' ? m.jsHeapSizeLimit : null;
    });
    if (typeof memInfo === 'number') heapLimitBytes = memInfo;
  } catch {}
  var base = __summarizeMemory(parsed, domCounters, heapLimitBytes);
  var snapshot = null;
  if (options.snapshot === true || typeof options.out === 'string') {
    var maxBytes = Math.min(Math.max(Number(options.maxBytes) || ${DEFAULT_HEAP_MAX_BYTES}, 1024), 32 * 1024 * 1024);
    var rawChunks = [];
    var seenBytes = 0;
    var droppedChunks = 0;
    var chunkSub = null;
    try {
      await page.cdp('HeapProfiler.enable', {});
      chunkSub = page.onCdp('HeapProfiler.addHeapSnapshotChunk', function (params) {
        var chunk = params && typeof params.chunk === 'string' ? params.chunk : '';
        if (!chunk) return;
        if (seenBytes >= maxBytes) {
          droppedChunks += 1;
          return;
        }
        rawChunks.push(chunk);
        seenBytes += chunk.length;
      });
      await chunkSub.ready;
      await page.cdp('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    } finally {
      if (chunkSub) { try { await chunkSub.stop(); } catch {} }
    }
    var built = __buildBoundedHeapSnapshot(rawChunks, maxBytes, __scrubProfileText);
    var name = String(options.out || ('heaps/heap-' + Date.now() + '.heapsnapshot'));
    await artifact(name, built.data);
    snapshot = {
      saved: name,
      bytes: built.bytes,
      chunks: built.chunks,
      truncated: built.truncated || droppedChunks > 0,
      droppedChunks: built.droppedChunks + droppedChunks,
      redacted: built.redacted,
    };
  }
  return {
    heap: base.heap,
    dom: base.dom,
    metrics: base.metrics,
    gcCollected,
    snapshot,
  };
}
`;
}
