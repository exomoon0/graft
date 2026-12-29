import assert from "node:assert/strict";
import test from "node:test";

const { browserControlsApi } = await import("../dist/code-api-controls.js");

test("G13: code-api-controls reports accept/multiple on file inputs and options_total on capped selects", () => {
  assert.match(browserControlsApi, /out\.accept\s*=/);
  assert.match(browserControlsApi, /out\.multiple\s*=\s*true/);
  assert.match(browserControlsApi, /out\.options_total\s*=\s*options\.length/);
  assert.match(browserControlsApi, /out\.options_total\s*=\s*items\.length/);
});

test("G13: bounded DataTransfer __pagePasteFiles dispatches paste event and enforces limits", () => {
  const fn = new Function(
    `${browserControlsApi}\nreturn { __pagePasteFiles, PASTE_FILES_LIMITS };`,
  );
  const { __pagePasteFiles, PASTE_FILES_LIMITS } = fn();
  assert.equal(PASTE_FILES_LIMITS.maxFiles, 10);

  let dispatchedEvent = null;
  let focused = false;
  const fakeTarget = {
    tagName: "TEXTAREA",
    focus() {
      focused = true;
    },
    dispatchEvent(evt) {
      dispatchedEvent = evt;
      return false;
    },
  };
  const added = [];
  class FakeDataTransfer {
    constructor() {
      this.items = {
        add(file) {
          added.push(file);
        },
      };
    }
  }
  class FakeClipboardEvent {
    constructor(type, init) {
      this.type = type;
      this.bubbles = init.bubbles;
      this.cancelable = init.cancelable;
      this.clipboardData = init.clipboardData;
    }
  }
  class FakeFile {
    constructor(parts, name, opts) {
      this.parts = parts;
      this.name = name;
      this.type = opts.type;
      this.size = parts[0]?.byteLength ?? 0;
    }
  }

  const prev = {
    document: globalThis.document,
    DataTransfer: globalThis.DataTransfer,
    ClipboardEvent: globalThis.ClipboardEvent,
    File: globalThis.File,
  };
  try {
    globalThis.document = {
      querySelector: () => fakeTarget,
      activeElement: fakeTarget,
      body: fakeTarget,
    };
    globalThis.DataTransfer = FakeDataTransfer;
    globalThis.ClipboardEvent = FakeClipboardEvent;
    globalThis.File = FakeFile;

    const payload = Buffer.from("hello paste").toString("base64");
    const res = __pagePasteFiles({
      selector: "textarea",
      files: [{ name: "note.txt", mimeType: "text/plain", base64: payload }],
      limits: PASTE_FILES_LIMITS,
    });
    assert.equal(focused, true);
    assert.equal(res.pasted, 1);
    assert.equal(res.totalBytes, 11);
    assert.equal(res.target, "textarea");
    assert.equal(res.defaultPrevented, true);
    assert.equal(dispatchedEvent?.type, "paste");
    assert.equal(added.length, 1);
    assert.equal(added[0].name, "note.txt");
    assert.equal(added[0].type, "text/plain");

    // Empty files rejected
    assert.throws(
      () => __pagePasteFiles({ selector: "textarea", files: [], limits: PASTE_FILES_LIMITS }),
      /INVALID_INPUT/,
    );
    // Count cap enforced
    const tooMany = Array.from({ length: PASTE_FILES_LIMITS.maxFiles + 1 }, (_, i) => ({
      name: `f${i}.txt`,
      mimeType: "text/plain",
      base64: payload,
    }));
    assert.throws(
      () => __pagePasteFiles({ selector: "textarea", files: tooMany, limits: PASTE_FILES_LIMITS }),
      /LIMIT_EXCEEDED/,
    );
    // Per-file byte cap enforced
    assert.throws(
      () =>
        __pagePasteFiles({
          selector: "textarea",
          files: [{ name: "big.bin", mimeType: "application/octet-stream", base64: payload }],
          limits: { ...PASTE_FILES_LIMITS, maxFileBytes: 4 },
        }),
      /LIMIT_EXCEEDED/,
    );
  } finally {
    if (prev.document === undefined) delete globalThis.document;
    else globalThis.document = prev.document;
    if (prev.DataTransfer === undefined) delete globalThis.DataTransfer;
    else globalThis.DataTransfer = prev.DataTransfer;
    if (prev.ClipboardEvent === undefined) delete globalThis.ClipboardEvent;
    else globalThis.ClipboardEvent = prev.ClipboardEvent;
    if (prev.File === undefined) delete globalThis.File;
    else globalThis.File = prev.File;
  }
});
