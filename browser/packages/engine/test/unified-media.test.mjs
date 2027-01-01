import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { parseDash, parseHls } from "../dist/media-manifest.js";
import { DownloadBus } from "../dist/native-browser-downloads.js";
import { mediaCall } from "../dist/native-browser-media.js";
import { browserMediaApi } from "../dist/code-media-api.js";
import { browserMediaChallengesApi } from "../dist/code-api-media-challenges.js";
import {
  REDACTED as MEDIA_REDACTED,
  MediaError,
  MediaHandleRegistry,
  UnifiedMediaLifecycle,
  detectProtectedMedia,
  isSignedUrlExpired,
  redactMediaHeaders,
  redactMediaText,
  redactMediaUrl,
  redactMediaValue,
} from "../dist/unified-media.js";

const NOW = Date.UTC(2026, 11, 31, 0, 0, 0);
const FUTURE_EPOCH = Math.floor((NOW + 3600_000) / 1000);
const LIVE_FUTURE_EPOCH = Math.floor((Date.now() + 3600_000) / 1000);
const PAST_EPOCH = Math.floor((NOW - 3600_000) / 1000);

const SCOPE_A = {
  owner: "agent-a",
  sessionId: "sess-1",
  tabId: 10,
  origin: "https://media.example",
};

const HLS_CLEAR = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720/index.m3u8
`;

const HLS_DRM = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.example/key?token=secret123"
#EXTINF:4.0,
seg0.ts
#EXT-X-ENDLIST
`;

const HLS_SESSION_KEY = `#EXTM3U
#EXT-X-SESSION-KEY:METHOD=AES-128,URI="https://keys.example/session-key"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
720/index.m3u8
`;

const DASH_CLEAR = `<?xml version="1.0"?>
<MPD mediaPresentationDuration="PT1M30S" type="static">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1" bandwidth="3000000" width="1280" height="720" codecs="avc1.4d401f">
        <BaseURL>video/720.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

const DASH_DRM = `<?xml version="1.0"?>
<MPD mediaPresentationDuration="PT1M30S" type="static">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <Representation id="v1" bandwidth="3000000" width="1280" height="720">
        <BaseURL>video/720.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

function makeFakePort() {
  const listeners = new Set();
  return {
    send: async (method) => {
      if (method === "Browser.setDownloadBehavior") return {};
      return {};
    },
    on: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit: (method, params) => {
      for (const fn of [...listeners]) fn(method, params);
    },
  };
}

test("full Discovery -> Select -> Inspect -> Save -> Download lifecycle", async () => {
  const savedFiles = [];
  const startedDownloads = [];
  const lifecycle = new UnifiedMediaLifecycle({
    now: () => NOW,
    fetchBytes: async (url, headers) => {
      assert.ok(url.includes("X-Amz-Signature=supersecret"));
      assert.equal(headers.Authorization, "Bearer live-secret");
      return {
        ok: true,
        status: 200,
        contentType: "video/mp4",
        bytes: new TextEncoder().encode("\x00\x00\x00\x18ftypmp42"),
      };
    },
    saveArtifact: async ({ name, bytes, mime }) => {
      savedFiles.push({ name, bytes: bytes.byteLength, mime });
      return { saved: name };
    },
    startDownload: async ({ url, filename }) => {
      startedDownloads.push({ url, filename });
      return {
        downloadId: 42,
        guid: "dl-guid-1",
        state: "completed",
        filename: filename ?? "clip.mp4",
        bytesReceived: 1024,
        totalBytes: 1024,
      };
    },
  });

  const signedVideoUrl = `https://cdn.example/clip.mp4?X-Amz-Signature=supersecret&X-Amz-Credential=AKIASECRET&Expires=${FUTURE_EPOCH}&token=tok123`;
  const discovery = lifecycle.discover(SCOPE_A, {
    elements: [
      {
        kind: "video",
        label: "Demo Clip",
        src: signedVideoUrl,
        mime: "video/mp4",
        width: 1920,
        height: 1080,
        duration: 42.5,
        currentTime: 5.0,
        playing: true,
        paused: false,
        ended: false,
        muted: false,
        volume: 0.8,
        headers: { Authorization: "Bearer live-secret", Cookie: "sid=abc123" },
      },
    ],
    manifests: [
      {
        url: `https://cdn.example/master.m3u8?Signature=mfsig&Expires=${FUTURE_EPOCH}`,
        parsed: parseHls(HLS_CLEAR, "https://cdn.example/master.m3u8"),
        manifestText: HLS_CLEAR,
      },
      {
        url: "https://cdn.example/manifest.mpd",
        parsed: parseDash(DASH_CLEAR, "https://cdn.example/manifest.mpd"),
        manifestText: DASH_CLEAR,
      },
    ],
    downloads: [
      {
        guid: "g-1",
        url: `https://cdn.example/report.pdf?token=dlsecret`,
        suggestedFilename: "report.pdf",
        state: "completed",
        totalBytes: 2048,
        receivedBytes: 2048,
        startedAt: NOW - 1000,
        endedAt: NOW,
      },
    ],
  });

  assert.equal(discovery.diagnostics.redacted, true);
  assert.equal(discovery.diagnostics.totalDiscovered, 4);
  assert.equal(discovery.diagnostics.availableCount, 4);
  assert.equal(discovery.diagnostics.protectedCount, 0);

  // Serialized discovery never leaks secrets
  const json = JSON.stringify(discovery);
  assert.ok(!json.includes("supersecret"));
  assert.ok(!json.includes("AKIASECRET"));
  assert.ok(!json.includes("tok123"));
  assert.ok(!json.includes("mfsig"));
  assert.ok(!json.includes("dlsecret"));
  assert.ok(!json.includes("live-secret"));

  // Select
  const playing = lifecycle.select(SCOPE_A, { kind: "video", playing: true, minHeight: 720 });
  assert.equal(playing.length, 1);
  const handleId = playing[0].handleId;

  // Inspect
  const inspected = lifecycle.inspect(SCOPE_A, handleId);
  assert.equal(inspected.handleId, handleId);
  assert.equal(inspected.available, true);
  assert.equal(inspected.protected, false);
  assert.deepEqual(inspected.capabilities, {
    canInspect: true,
    canSave: true,
    canDownload: true,
  });
  assert.ok(inspected.url.includes(`X-Amz-Signature=${encodeURIComponent(MEDIA_REDACTED)}`));

  // Save
  const saved = await lifecycle.save(SCOPE_A, handleId, { name: "demo.mp4", folder: "media" });
  assert.equal(saved.handleId, handleId);
  assert.equal(saved.saved, "media/demo.mp4");
  assert.equal(saved.mime, "video/mp4");
  assert.ok(!saved.url.includes("supersecret"));
  assert.equal(savedFiles.length, 1);

  // Download
  const downloaded = await lifecycle.download(SCOPE_A, handleId, { filename: "demo.mp4" });
  assert.equal(downloaded.handleId, handleId);
  assert.equal(downloaded.downloadId, 42);
  assert.equal(downloaded.state, "completed");
  assert.ok(!downloaded.url.includes("supersecret"));
  assert.equal(startedDownloads.length, 1);

  // Streaming manifest cannot be directly downloaded as a single file
  const hlsItem = lifecycle.select(SCOPE_A, { kind: "hls" })[0];
  assert.equal(hlsItem.capabilities.canDownload, false);
  await assert.rejects(
    () => lifecycle.download(SCOPE_A, hlsItem.handleId),
    (err) => err instanceof MediaError && err.code === "download_not_supported",
  );
});

test("scoped handle isolation and stale handle rejection fail closed", () => {
  const registry = new MediaHandleRegistry();
  const lifecycle = new UnifiedMediaLifecycle({ now: () => NOW }, registry);

  const discovery = lifecycle.discover(SCOPE_A, {
    elements: [{ kind: "image", src: "https://media.example/a.png", label: "Poster" }],
  });
  const handleId = discovery.handles[0];

  const wrongOwner = { ...SCOPE_A, owner: "agent-b" };
  const wrongSession = { ...SCOPE_A, sessionId: "sess-2" };
  const wrongTab = { ...SCOPE_A, tabId: 99 };
  const wrongOrigin = { ...SCOPE_A, origin: "https://evil.example" };

  for (const badScope of [wrongOwner, wrongSession, wrongTab, wrongOrigin]) {
    assert.throws(
      () => lifecycle.inspect(badScope, handleId),
      (err) => err instanceof MediaError && err.code === "scope_mismatch",
    );
    assert.throws(
      () => lifecycle.select(badScope, { handleId }),
      (err) => err instanceof MediaError && err.code === "scope_mismatch",
    );
  }

  // Unknown handle
  assert.throws(
    () => lifecycle.inspect(SCOPE_A, "mh_nonexistent"),
    (err) => err instanceof MediaError && err.code === "stale_handle",
  );

  // Invalidated tab (navigation / detach)
  registry.invalidateTab(SCOPE_A.tabId);
  assert.throws(
    () => lifecycle.inspect(SCOPE_A, handleId),
    (err) => err instanceof MediaError && err.code === "stale_handle",
  );
});

test("explicit unavailable reasons and strict protected-media refusal", async () => {
  let fetchCalled = false;
  let downloadCalled = false;
  const lifecycle = new UnifiedMediaLifecycle({
    now: () => NOW,
    fetchBytes: async (url) => {
      fetchCalled = true;
      if (url.includes("huge.bin")) {
        return {
          ok: true,
          status: 200,
          bytes: new Uint8Array(100),
          contentType: "application/octet-stream",
        };
      }
      if (url.includes("server500.mp4")) {
        return { ok: false, status: 500, bytes: new Uint8Array(0) };
      }
      if (url.includes("forbidden.mp4")) {
        return { ok: false, status: 403, bytes: new Uint8Array(0) };
      }
      if (url.includes("waf.pdf")) {
        return {
          ok: true,
          status: 200,
          contentType: "text/html",
          bytes: new TextEncoder().encode("<!doctype html><html>blocked</html>"),
        };
      }
      return { ok: true, status: 200, bytes: new Uint8Array([1, 2, 3]) };
    },
    saveArtifact: async ({ name }) => ({ saved: name }),
    startDownload: async () => {
      downloadCalled = true;
      return { state: "completed", bytesReceived: 0, totalBytes: 0 };
    },
  });

  // Invalid scope
  assert.throws(
    () => lifecycle.discover({ owner: "", sessionId: "s", tabId: 1, origin: "https://x.test" }, {}),
    (err) => err instanceof MediaError && err.code === "invalid_input",
  );

  const discovery = lifecycle.discover(SCOPE_A, {
    elements: [
      { kind: "video", src: "https://media.example/eme.mp4", hasMediaKeys: true },
      { kind: "video", src: "https://media.example/enc.mp4", encrypted: true },
      { kind: "video", src: "https://media.example/wv.mp4", drmSystem: "com.widevine.alpha" },
      { kind: "video", src: "https://media.example/prot.mp4", protected: true },
      { kind: "image", src: "blob:https://media.example/revoked", blobRevoked: true },
      { kind: "canvas", crossOriginTainted: true },
      { kind: "video", src: `https://cdn.example/old.mp4?Expires=${PAST_EPOCH}&Signature=oldsig` },
      { kind: "image" }, // not_found
      { kind: "video", src: "ftp://files.example/clip.mp4" },
      { kind: "video", src: "https://cdn.example/huge.bin" },
      { kind: "video", src: "https://cdn.example/server500.mp4" },
      { kind: "video", src: "https://cdn.example/forbidden.mp4" },
      { kind: "video", src: "https://cdn.example/waf.pdf" },
    ],
    manifests: [
      { url: "https://cdn.example/drm.m3u8", manifestText: HLS_DRM },
      { url: "https://cdn.example/skey.m3u8", manifestText: HLS_SESSION_KEY },
      { url: "https://cdn.example/drm.mpd", manifestText: DASH_DRM },
    ],
  });

  const byUrlOrIndex = (i) => discovery.items[i];
  assert.equal(byUrlOrIndex(0).unavailableReason, "drm_protected");
  assert.equal(byUrlOrIndex(1).unavailableReason, "drm_protected");
  assert.equal(byUrlOrIndex(2).unavailableReason, "drm_protected");
  assert.equal(byUrlOrIndex(3).unavailableReason, "protected_media");
  assert.equal(byUrlOrIndex(4).unavailableReason, "blob_unavailable");
  assert.equal(byUrlOrIndex(5).unavailableReason, "cross_origin_restricted");
  assert.equal(byUrlOrIndex(6).unavailableReason, "signed_url_expired");
  assert.equal(byUrlOrIndex(7).unavailableReason, "not_found");
  assert.equal(byUrlOrIndex(13).unavailableReason, "drm_protected");
  assert.equal(byUrlOrIndex(14).unavailableReason, "drm_protected");
  assert.equal(byUrlOrIndex(15).unavailableReason, "drm_protected");

  // Protected media strictly refuses save AND download without touching adapters
  for (const idx of [0, 1, 2, 3, 13, 14, 15]) {
    const item = byUrlOrIndex(idx);
    await assert.rejects(
      () => lifecycle.save(SCOPE_A, item.handleId),
      (err) =>
        err instanceof MediaError &&
        (err.code === "drm_protected" || err.code === "protected_media"),
    );
    await assert.rejects(
      () => lifecycle.download(SCOPE_A, item.handleId),
      (err) =>
        err instanceof MediaError &&
        (err.code === "drm_protected" || err.code === "protected_media"),
    );
  }
  assert.equal(fetchCalled, false);
  assert.equal(downloadCalled, false);

  // Remaining unavailable reasons on save/download
  await assert.rejects(
    () => lifecycle.download(SCOPE_A, byUrlOrIndex(8).handleId),
    (err) => err instanceof MediaError && err.code === "download_not_supported",
  );
  await assert.rejects(
    () => lifecycle.save(SCOPE_A, byUrlOrIndex(9).handleId, { maxBytes: 10 }),
    (err) => err instanceof MediaError && err.code === "too_large",
  );
  await assert.rejects(
    () => lifecycle.save(SCOPE_A, byUrlOrIndex(10).handleId),
    (err) => err instanceof MediaError && err.code === "fetch_failed",
  );
  await assert.rejects(
    () => lifecycle.save(SCOPE_A, byUrlOrIndex(11).handleId),
    (err) => err instanceof MediaError && err.code === "signed_url_expired",
  );
  await assert.rejects(
    () => lifecycle.save(SCOPE_A, byUrlOrIndex(12).handleId, { expect: "pdf" }),
    (err) => err instanceof MediaError && err.code === "unsupported_format",
  );

  // Missing adapter fails closed
  const noAdapters = new UnifiedMediaLifecycle({ now: () => NOW });
  const d2 = noAdapters.discover(SCOPE_A, {
    elements: [{ kind: "video", src: "https://cdn.example/ok.mp4" }],
  });
  await assert.rejects(
    () => noAdapters.save(SCOPE_A, d2.handles[0]),
    (err) => err instanceof MediaError && err.code === "download_not_supported",
  );
  await assert.rejects(
    () => noAdapters.download(SCOPE_A, d2.handles[0]),
    (err) => err instanceof MediaError && err.code === "download_not_supported",
  );
});

test("secret and signed-URL redaction across URLs, headers, text, and MediaError JSON", () => {
  const rawUrl =
    "https://user:pass@cdn.example/v.mp4?X-Amz-Signature=sig1&X-Amz-Credential=cred1&Policy=pol1&Key-Pair-Id=K1&token=t1&hdnts=st=1~hmac=abc&ok=1#frag";
  const redactedUrl = redactMediaUrl(rawUrl);
  for (const secret of ["user", "pass", "sig1", "cred1", "pol1", "K1", "t1", "hmac=abc", "frag"]) {
    assert.ok(!redactedUrl.includes(secret), `leaked ${secret} in ${redactedUrl}`);
  }
  assert.ok(redactedUrl.includes("ok=1"));

  const redactedHeaders = redactMediaHeaders({
    Authorization: "Bearer super-secret-jwt",
    Cookie: "session=xyz",
    "X-Amz-Security-Token": "aws-tok",
    "Content-Type": "application/vnd.apple.mpegurl",
  });
  assert.equal(redactedHeaders.Authorization, MEDIA_REDACTED);
  assert.equal(redactedHeaders.Cookie, MEDIA_REDACTED);
  assert.equal(redactedHeaders["X-Amz-Security-Token"], MEDIA_REDACTED);
  assert.equal(redactedHeaders["Content-Type"], "application/vnd.apple.mpegurl");

  const err = new MediaError(
    "fetch_failed",
    "save",
    `failed fetching ${rawUrl} with Authorization: Bearer super-secret`,
    { handleId: "mh_1", details: { headers: { Cookie: "s=1" }, url: rawUrl } },
  );
  const serialized = JSON.stringify(err.toJSON());
  for (const secret of ["sig1", "cred1", "super-secret", "s=1", "user:pass"]) {
    assert.ok(!serialized.includes(secret), `leaked ${secret} in ${serialized}`);
  }

  const scrubbed = redactMediaText("Set-Cookie: a=b\nhttps://x.test/a?Signature=secret999");
  assert.ok(!scrubbed.includes("a=b"));
  assert.ok(!scrubbed.includes("secret999"));

  const deep = redactMediaValue({
    nested: { url: rawUrl, requestHeaders: { Authorization: "Bearer zzz" } },
  });
  assert.ok(!JSON.stringify(deep).includes("sig1"));
  assert.ok(!JSON.stringify(deep).includes("zzz"));

  // Signed URL expiry helpers
  assert.equal(isSignedUrlExpired(`https://x.test/a?Expires=${PAST_EPOCH}`, NOW), true);
  assert.equal(isSignedUrlExpired(`https://x.test/a?Expires=${FUTURE_EPOCH}`, NOW), false);
  assert.equal(isSignedUrlExpired("https://x.test/a?se=2020-01-01T00:00:00Z", NOW), true);
  assert.equal(
    isSignedUrlExpired("https://x.test/a?X-Amz-Date=20200101T000000Z&X-Amz-Expires=60", NOW),
    true,
  );
  assert.equal(detectProtectedMedia({ manifestText: HLS_CLEAR }).protected, false);
});

test("backward compatibility: page.media(), page.media.inspect(), saveMedia(), and page.downloads", async () => {
  // 1. DownloadBus redacts signed query params while keeping full lifecycle behavior
  const port = makeFakePort();
  const bus = new DownloadBus(port);
  await bus.start();
  const wait = bus.waitFor({ filename: "export.csv" }, 2000);
  port.emit("Browser.downloadWillBegin", {
    guid: "g-dl-1",
    url: "https://s3.example/export.csv?X-Amz-Signature=topsecret&Policy=p1&Key-Pair-Id=k1&ok=yes",
    suggestedFilename: "export.csv",
  });
  port.emit("Browser.downloadProgress", {
    guid: "g-dl-1",
    state: "completed",
    receivedBytes: 120,
    totalBytes: 120,
    filePath: "/tmp/export.csv",
  });
  const dl = await wait;
  assert.equal(dl.state, "completed");
  assert.ok(!dl.url.includes("topsecret"));
  assert.ok(!dl.url.includes("p1"));
  assert.ok(dl.url.includes("ok=yes"));
  await bus.stop();

  // 2. mediaCall redacts headers/URLs and flags DRM manifests honestly
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes("drm.m3u8")) {
        return new Response(HLS_DRM, { status: 200 });
      }
      if (String(url).includes("clear.m3u8")) {
        return new Response(HLS_CLEAR, { status: 200 });
      }
      return new Response("forbidden", { status: 403 });
    };
    const clear = await mediaCall(1, {
      url: `https://cdn.example/clear.m3u8?Signature=sec&Expires=${LIVE_FUTURE_EPOCH}`,
      headers: { Authorization: "Bearer mytok", Accept: "application/vnd.apple.mpegurl" },
    });
    assert.equal(clear.masters.length, 1);
    assert.equal(clear.headers.Authorization, MEDIA_REDACTED);
    assert.ok(!clear.manifests[0].includes("sec"));

    const drm = await mediaCall(1, { url: "https://cdn.example/drm.m3u8" });
    assert.equal(drm.protected, true);
    assert.equal(drm.unavailableReason, "drm_protected");
    assert.equal(drm.masters.length, 0);

    const expired = await mediaCall(1, { url: "https://cdn.example/expired.m3u8?token=t99" });
    assert.equal(expired.unavailableReason, "signed_url_expired");
    assert.ok(!expired.unavailableReasons[0].url.includes("t99"));
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. Sandbox helpers: __pageMedia reports protected + redacted src, __saveMedia refuses DRM
  const sandbox = vm.createContext({
    URL,
    btoa,
    console,
    setTimeout,
    clearTimeout,
    location: { href: "https://media.example/watch" },
    document: {
      title: "Player",
      querySelectorAll: (sel) => {
        if (sel === "video,audio") {
          return [
            {
              tagName: "VIDEO",
              paused: false,
              ended: false,
              readyState: 4,
              currentTime: 10,
              duration: 60,
              muted: false,
              volume: 1,
              playbackRate: 1,
              currentSrc: "https://cdn.example/v.mp4?token=secretQuery",
              src: "",
              mediaKeys: { keySystem: "com.widevine.alpha" },
              dataset: {},
              getBoundingClientRect: () => ({ width: 640, height: 360 }),
              getAttribute: () => "Main Video",
            },
          ];
        }
        return [];
      },
    },
    navigator: {},
    HTMLCanvasElement: class {},
    HTMLImageElement: class {},
    getComputedStyle: () => ({ backgroundImage: "" }),
    browser: {
      page: () => ({
        evaluate: async (fn, args) => fn(args),
        inspect: async (fn, args) => fn(args),
      }),
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { "content-type": "image/png" },
        base64: "iVBORw0KGgo=",
        bytes: 8,
      }),
    },
    __call: async () => ({ ok: true }),
    __sleep: async () => {},
    __otherFrames: async () => [],
  });
  vm.runInContext(browserMediaApi, sandbox);
  vm.runInContext(browserMediaChallengesApi, sandbox);

  const inspected = vm.runInContext("__pageMedia()", sandbox);
  assert.equal(inspected.media[0].protected, true);
  assert.equal(inspected.media[0].unavailableReason, "drm_protected");
  assert.ok(!inspected.media[0].src.includes("secretQuery"));

  // __saveMedia refuses DRM-protected media and redacts signed URLs on normal saves
  await assert.rejects(
    () => vm.runInContext('__saveMedia(1, "video,audio")', sandbox),
    /DRM_PROTECTED/,
  );
  const saved = await vm.runInContext(
    '__saveMedia(1, "https://cdn.example/pic.png?X-Amz-Signature=hideme&ok=1")',
    sandbox,
  );
  assert.equal(saved.length, 1);
  assert.ok(!saved[0].url.includes("hideme"));
  assert.ok(saved[0].url.includes("ok=1"));
});
