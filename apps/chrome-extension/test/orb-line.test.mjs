import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

async function view() {
  // The bundle stays in the package so its external react resolves to this app's copy.
  const directory = await mkdtemp(fileURLToPath(new URL("./.orb-line-", import.meta.url)));
  const stub = join(directory, "ui.mjs");
  await writeFile(
    stub,
    [
      'import { createElement } from "react";',
      "export function ChatSwitcher() { return null; }",
      "export function xrayParts() { return []; }",
      'export const piSlashCommandsKey = "graftPiSlashCommands";',
      "export function useAgentFlag() { return [false, () => {}]; }",
      "export function useDeveloperMode() { return [false, () => {}]; }",
      "export function formatSeconds(s) { return s + 's'; }",
      "export function ChatTranscript(props) {",
      '  return createElement("section", { className: "transcript", "data-rows": props.rows.length, "data-running": String(props.running) });',
      "}",
      "export function AnswerLines(props) {",
      "  if (!props.footer) return null;",
      '  const text = props.footer.lines.map((line) => line.text || line.label).join(" ");',
      '  return createElement("div", { className: "answer-lines" }, text);',
      "}",
      "export function PiModelPicker(props) {",
      '  return createElement("details", { className: "pi-picker" },',
      '    createElement("summary", { id: props.id }, props.selected ? props.selected.name : "Loading model…"));',
      "}",
      "export function PiThinkingPicker(props) {",
      '  return createElement("details", { className: "pi-picker pi-picker-effort" },',
      '    createElement("summary", { id: props.id }, props.selected ? props.selected[0].toUpperCase() + props.selected.slice(1) : "Not supported"));',
      "}",
      "",
    ].join("\n"),
  );
  const outfile = join(directory, "view.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/orb/orb-view.tsx", import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    external: ["react", "react-dom", "react/jsx-runtime"],
    alias: { "@graft/ui": stub },
  });
  try {
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const model = {
  host: "x.com",
  chatId: "c1",
  notice: "",
  ask: "",
  busy: false,
  learning: false,
  chats: [],
  context: [],
  tabChoices: null,
  running: new Set(),
  needs: new Set(),
};
const actions = {
  submit() {},
  minimize() {},
  selectChat() {},
  newChat() {},
  loadChats() {},
  toSidePanel() {},
  answerOffer() {},
  answerWrong() {},
  toggleLearning() {},
  expand() {},
  collapse() {},
  stop() {},
  handoffDone() {},
  handoffSkip() {},
  promote() {},
  copyAnswer() {},
  dismissHint() {},
  removeContext() {},
  pickTabs() {},
  addContext() {},
};

test("the compose box carries one model pill under the field (effort rides inline, no second pill)", async () => {
  const orb = await view();
  const models = [
    {
      provider: "google",
      id: "gemini-test",
      name: "Gemini Test",
      thinkingLevels: ["low", "high"],
      defaultThinkingLevel: "low",
    },
  ];
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        models,
        model: { provider: "google", id: "gemini-test", name: "Gemini Test" },
        thinkingLevels: ["low", "high"],
        thinkingLevel: "low",
      },
      actions: { ...actions, selectModel() {}, selectThinking() {}, openModels() {} },
    }),
  );
  assert.match(html, /orb-model-meta/, "one small line under the composer");
  assert.match(html, /id="orb-model-picker"/);
  assert.match(html, /Gemini Test/, "the current model shows as the badge");
  assert.doesNotMatch(html, /orb-thinking-picker/, "no standalone Medium pill returns");
});

test("without a catalog the model row is absent and the box is unchanged", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model },
      actions: { ...actions, selectModel() {}, selectThinking() {}, openModels() {} },
    }),
  );
  assert.doesNotMatch(html, /orb-model-meta|orb-model-picker/);
});

test("a running step is the one-line working bar: dots, the step, Stop and one ↗", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        startedAt: Date.now() - 4000,
        line: { text: "Reading your orders · 23 found", more: false },
      },
      actions,
    }),
  );
  assert.match(html, /data-state="working"/);
  assert.match(html, /class="isl-bar"[^>]*role="button"/, "the bar opens the transcript");
  assert.match(html, /ink-dots" data-live="true"/);
  assert.match(html, /Reading your orders · 23 found/);
  assert.match(html, /aria-label="Stop"/);
  assert.equal(html.match(/aria-label="Open in Side Panel"/g)?.length, 1);
  assert.doesNotMatch(html, /<textarea|isl-line-more|Continue in panel|☰/);
});

test("the folded bar shows the engine's live caption, and a failed step is just the latest line", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        folded: true,
        caption: "Click failed: retrying with the search box",
        line: { text: "Reading", more: false },
      },
      actions,
    }),
  );
  assert.match(html, /data-state="working"/);
  assert.match(html, /Click failed: retrying with the search box/);
  assert.doesNotMatch(html, /isl-error|Retry/);
});

test("clicking the bar opens the live transcript in the same box, with the composer under it", async () => {
  const orb = await view();
  const rows = [
    { kind: "entry", key: "e1" },
    { kind: "tool-group", key: "g1" },
  ];
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model, expanded: true, rows, line: { text: "Reading", more: false } },
      actions,
    }),
  );
  assert.match(html, /data-state="transcript"/);
  assert.match(html, /class="transcript" data-rows="2" data-running="true"/);
  assert.match(html, /aria-label="Collapse"/);
  assert.equal(html.match(/aria-label="Open in Side Panel"/g)?.length, 1);
  assert.match(html, /aria-label="Add a tab"/);
  assert.match(html, /<textarea/);
  assert.match(html, /aria-label="Send"/);
  assert.ok(html.indexOf("transcript") < html.indexOf("<textarea"), "composer below the turns");
});

test("a hand-off stays a compact bar: the ask, an optional field, I'm done and Skip", async () => {
  const orb = await view();
  const plain = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model, handoff: { message: "Please solve the hCaptcha" } },
      actions,
    }),
  );
  assert.match(plain, /data-state="handoff"/);
  assert.match(plain, /Waiting on you/);
  assert.match(plain, /Please solve the hCaptcha/);
  assert.match(plain, />I&#x27;m done</);
  assert.match(plain, />Skip</);
  assert.doesNotMatch(plain, /<input|class="transcript"|<textarea/);
  const typed = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        expanded: true,
        handoff: { message: "Enter the code we texted you", confirm: "Verify" },
      },
      actions,
    }),
  );
  assert.match(typed, /data-state="handoff"/, "never auto-expands to the transcript");
  assert.match(typed, /<input[^>]*aria-label="Type the answer"/);
  assert.match(typed, />Verify</);
});

test("a generic hand-off ask shows one label, never Waiting on you stacked over Needs you", async () => {
  const orb = await view();
  for (const message of ["Needs you", "Graft needs you in this tab.", ""]) {
    const html = renderToStaticMarkup(
      createElement(orb.OrbBox, {
        model: { ...model, expanded: true, handoff: { message } },
        actions,
      }),
    );
    assert.match(html, /Waiting on you/, JSON.stringify(message));
    assert.doesNotMatch(html, /isl-handoff-text/, JSON.stringify(message));
  }
  const specific = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model, expanded: true, handoff: { message: "Please solve the hCaptcha" } },
      actions,
    }),
  );
  assert.match(specific, /Waiting on you/);
  assert.match(specific, /isl-handoff-text">Please solve the hCaptcha/);
});

test("a turn that ends in an error says so in place, with the composer right below", async () => {
  const orb = await view();
  const cause = "Steam asked for a sign-in before it would show the editions list.";
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model, line: { title: "Couldn't finish", text: cause, more: true } },
      actions,
    }),
  );
  assert.match(html, /data-state="answer"/);
  assert.match(html, /class="isl-error-line"/);
  assert.match(html, new RegExp(cause));
  assert.doesNotMatch(html, />Retry<|>Open in panel<|isl-error-actions/);
  assert.ok(html.indexOf("isl-error-line") < html.indexOf("<textarea"));
});

test("compose keeps + and Send, a single ↗, and a readable placeholder", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, { model: { ...model, chatId: undefined }, actions }),
  );
  assert.match(html, /data-state="compose"/);
  assert.match(html, /aria-label="Add a tab"/);
  assert.match(html, /aria-label="Send"/);
  assert.equal(html.match(/aria-label="Open in Side Panel"/g)?.length, 1);
  assert.match(html, /placeholder="Ask…"/);
  assert.doesNotMatch(html, /☰|⌘↵/);
});

const footer = {
  lines: [
    {
      kind: "receipt",
      receipt: "speed",
      lead: "0.4 s via skill",
      rest: ["no model"],
      text: "0.4 s via skill · no model",
      short: "0.4 s · via skill",
    },
    { kind: "learned", text: "Learned: orders" },
  ],
};

test("a finished answer shows the echo, the prose with an inline Copy button, and no footer row", async () => {
  const orb = await view();
  const done = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        asked: "How many orders?",
        startedAt: new Date(2026, 10, 25, 13, 47, 0).getTime(),
        durationMs: 33_200,
        line: { text: "Twenty three orders.", more: true },
        footer,
      },
      actions,
    }),
  );
  assert.match(done, /data-state="answer"/);
  assert.match(done, /isl-answer/);
  assert.match(done, /class="isl-echo-text">How many orders\?</);
  assert.match(done, /<p>Twenty three orders\.<span class="isl-copy-anchor">/);
  assert.match(done, /aria-label="Copy"/);
  assert.doesNotMatch(
    done,
    /isl-foot|33s|13:47|via skill|no model|0\.4s|Retry|Wrong answer|Learned|⚡/,
  );
  const running = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: { ...model, line: { text: "Reading your orders · 23 found", more: false }, footer },
      actions,
    }),
  );
  assert.doesNotMatch(running, /isl-foot|isl-copy/);
});

test("Compose never shows the X-Ray strip or the power row", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, {
      model: {
        ...model,
        chatId: undefined,
        xray: { apis: 4, boosts: 1, watches: 1 },
        fillForm: true,
        context: [{ tabId: 1, title: "Shop", host: "shop.com" }],
      },
      actions,
    }),
  );
  assert.doesNotMatch(html, /isl-xray|isl-power|Boost this site/);
  assert.doesNotMatch(html, /Fill this form|isl-whisper|Type \//);
  assert.match(html, /isl-context/);
  // The site chip is a cap above the input row, never inline beside the field.
  const chip = html.indexOf("isl-context");
  const row = html.indexOf("isl-input");
  assert.ok(chip >= 0 && row > chip, "isl-context renders before (above) isl-input");
  assert.doesNotMatch(html.slice(row), /isl-context/);
});

test("Teach folds the box to its pill", async () => {
  const orb = await view();
  const html = renderToStaticMarkup(
    createElement(orb.OrbBox, { model: { ...model, learning: true, learnFound: 3 }, actions }),
  );
  assert.match(html, /data-state="teach"/);
  assert.match(html, /Teaching · 3 APIs/);
  assert.doesNotMatch(html, /<textarea/);
});
