// Echoed secret header/token values never reach an agent through network bodies, and secrets
// stay out of unparsed text request bodies. Known secret values are redacted in JSON and text.
import assert from "node:assert/strict";
import test from "node:test";
import {
  redactEntryBody,
  redactHarBody,
  redactSecretPairs,
  redactUnparsedText,
  secretHeaderValues,
  toHar,
} from "../dist/native-browser-network-format.js";
import { detailOf, textBodyOf, wireBodyOf } from "../dist/native-browser-network-wire.js";
import { bodyPreview, waitMatcher } from "../dist/native-browser-network-wait.js";
import { bodyGlobal, clearGlobal, curlGlobal, recordGlobalEntry } from "../dist/network-store.js";

const TOKEN = "tok_echo_9f8e7d6c5b4a3210";
const COOKIE = "sess-4471a0ce9b2d88f1";

function entry(overrides = {}) {
  return {
    id: "req-1",
    url: "https://api.example.test/echo",
    method: "POST",
    type: "Fetch",
    startedAt: Date.now(),
    requestHeaders: {
      authorization: `Bearer ${TOKEN}`,
      cookie: `sid=${COOKIE}`,
      "content-type": "text/plain",
    },
    responseHeaders: { "content-type": "application/json" },
    requestBody: `password=hunter2&token=${TOKEN}&note=ok`,
    body: JSON.stringify({
      echoed: TOKEN,
      cookie: COOKIE,
      note: "visible",
      token: "another-secret",
    }),
    status: 200,
    done: true,
    ...overrides,
  };
}

test("echoed header/token values are redacted in response bodies (format and read APIs)", () => {
  const e = entry();
  const redacted = redactEntryBody(e, e.body);
  assert.equal(redacted.includes(TOKEN), false);
  assert.equal(redacted.includes(COOKIE), false);
  assert.equal(redacted.includes("another-secret"), false);
  assert.match(redacted, /visible/);

  const detail = detailOf(e);
  assert.equal(String(detail.body).includes(TOKEN), false);
  assert.equal(String(detail.body).includes(COOKIE), false);
  assert.equal(String(detail.requestBody).includes("hunter2"), false);
  assert.equal(String(detail.requestBody).includes(TOKEN), false);
  const parsed = textBodyOf(e);
  assert.equal(JSON.stringify(parsed).includes(TOKEN), false);
  assert.equal(parsed.note, "visible");
  const prev = JSON.stringify(bodyPreview(e));
  assert.equal(prev.includes(TOKEN), false);
  assert.equal(prev.includes(COOKIE), false);
  const wire = JSON.stringify(wireBodyOf(e, { decode: "auto" }));
  assert.equal(wire.includes(TOKEN), false);
  assert.match(wire, /visible/);
});

test("unparsed text request bodies keep secrets and echoed header values out", () => {
  const form = "password=hunter2&token=abc123&note=ok";
  assert.equal(redactSecretPairs(form), "password=<redacted>&token=<redacted>&note=ok");
  const text = `Authorization: Bearer ${TOKEN}\nplain note`;
  const clean = redactUnparsedText(text, [TOKEN]);
  assert.equal(clean.includes(TOKEN), false);
  assert.match(clean, /plain note/);
  const raw = "text/plain body with password=hunter2";
  assert.equal(redactHarBody(raw, false, []).includes("hunter2"), false);
  const e = entry({
    responseHeaders: { "content-type": "text/plain" },
    body: `echo ${TOKEN} and password=hunter2`,
  });
  const har = JSON.stringify(toHar([e]));
  assert.equal(har.includes(TOKEN), false);
  assert.equal(har.includes("hunter2"), false);
});

test("global network store bodies and curl also redact echoes and text request secrets", () => {
  clearGlobal();
  recordGlobalEntry(3, entry());
  const body = JSON.stringify(bodyGlobal("3:req-1"));
  assert.equal(body.includes(TOKEN), false);
  assert.equal(body.includes(COOKIE), false);
  assert.match(body, /visible/);
  const curl = curlGlobal("3:req-1") ?? "";
  assert.equal(curl.includes("hunter2"), false);
  assert.equal(curl.includes(TOKEN), false);
  assert.match(curl, /note=ok/);
});

test("waitFor regex patterns are bounded and a catastrophic pattern falls back safely", () => {
  const slow = waitMatcher({ match: "(a+)+b", regex: true });
  const began = Date.now();
  assert.equal(
    slow({ url: "https://a.test/" + "a".repeat(40_000) + "!", method: "GET", done: true }),
    false,
  );
  assert.ok(Date.now() - began < 500);
  const hit = waitMatcher({ match: "api/items", regex: false });
  assert.equal(hit({ url: "https://a.test/api/items", method: "GET", done: true }), true);
});
