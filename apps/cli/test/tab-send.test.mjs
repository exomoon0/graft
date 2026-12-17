// Unit tests for `graft tab send`: URL sanitization, tab selection, public ability/note
// filtering, payload schema validation, and resolution through the shared remote config.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildTabSendBody,
  collectSiteCapabilities,
  sanitizePublicAbility,
  sanitizeTabUrl,
  sanitizeValue,
  selectTabs,
  tabSendPreview,
} from "../dist/tab-send.js";
import { addRemote, resolveHostTarget } from "../dist/remotes.js";

test("sanitizeTabUrl strips credentials, fragments, auth and signed query params", () => {
  assert.equal(
    sanitizeTabUrl(
      "https://user:pass@www.example.com/login?token=secret&utm_source=mail&X-Amz-Signature=abc&color=blue#frag",
    ),
    "https://www.example.com/login?utm_source=mail&color=blue",
  );
  assert.equal(sanitizeTabUrl("https://example.com/x?token=1"), "https://example.com/x");
  assert.equal(sanitizeTabUrl("http://example.com/path"), "http://example.com/path");
  assert.equal(
    sanitizeTabUrl("https://example.com/?q=Bearer abcdefghijklmnop&keep=yes"),
    "https://example.com/?keep=yes",
  );
  assert.equal(
    sanitizeTabUrl(
      "https://example.com/x?X-Goog-Signature=1&session=2&sig=3&SAMLResponse=4&keep=yes",
    ),
    "https://example.com/x?keep=yes",
  );
  for (const bad of [
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    "mailto:a@example.com",
    "not a url",
    "https://example.com/code/123456",
    "https://example.com/Bearer%20abcdefghijklmnop",
  ])
    assert.equal(sanitizeTabUrl(bad), undefined, bad);
});

test("selectTabs picks the active tab, a tab id or a group and skips UI/non-http tabs", () => {
  const tabs = [
    {
      id: 1,
      title: "Sign in",
      url: "https://www.example.com/login?token=x#frag",
      active: true,
      groupId: 5,
    },
    {
      id: 2,
      title: "Graft",
      url: "https://graft.example.com/ui",
      active: false,
      graftUi: true,
      groupId: 5,
    },
    {
      id: 3,
      title: "Paper",
      url: "https://docs.example.org/paper?utm_source=x&session=y",
      active: false,
      groupId: 5,
    },
    { id: 4, title: "Script", url: "javascript:alert(1)", active: false, groupId: 5 },
    { id: 5, title: "Other", url: "https://other.example.net/", active: false, groupId: null },
  ];
  const groups = [{ groupId: 5, title: "Research" }];
  assert.deepEqual(selectTabs(tabs, groups), [
    {
      url: "https://www.example.com/login",
      title: "Sign in",
      active: true,
      groupId: 5,
      groupTitle: "Research",
    },
  ]);
  assert.equal(
    selectTabs(tabs, groups, { tab: "3" })[0].url,
    "https://docs.example.org/paper?utm_source=x",
  );
  assert.deepEqual(
    selectTabs(tabs, groups, { group: "Research" }).map((tab) => tab.url),
    ["https://www.example.com/login", "https://docs.example.org/paper?utm_source=x"],
  );
  assert.deepEqual(
    selectTabs(tabs, groups, { group: "5" }).map((tab) => tab.title),
    ["Sign in", "Paper"],
  );
  assert.throws(() => selectTabs(tabs, groups, { tab: "2" }), /No http\(s\) tab/);
  assert.throws(() => selectTabs(tabs, groups, { tab: "99" }), /No tab with id 99/);
  assert.throws(() => selectTabs(tabs, groups, { tab: "x" }), /numeric tab id/);
  assert.throws(
    () => selectTabs(tabs, groups, { tab: "1", group: "Research" }),
    /either --tab or --group/,
  );
  assert.throws(() => selectTabs(tabs, groups, { group: "Missing" }), /Groups: Research/);
  assert.throws(
    () => selectTabs([{ id: 1, url: "https://a.test/", active: true, graftUi: true }], []),
    /No active tab/,
  );
  assert.throws(
    () => selectTabs([{ id: 1, url: "javascript:alert(1)", active: true }], []),
    /No http\(s\) tab/,
  );
});

test("capability sanitizers drop secret/forbidden keys and scrub credential-looking text", () => {
  const cleaned = sanitizeValue({
    folder: "inbox",
    description: "Read messages",
    format: "json",
    platform: "web",
    password: "p",
    token: "t",
    cookie: "c",
    cookies: ["c"],
    localStorage: { a: 1 },
    formData: { a: 1 },
    autoRunScript: "alert(1)",
    autoRun: true,
    permissions: ["tabs"],
    handler: "fn",
    function: "fn",
    code: "x",
    recordedSteps: [],
    keychain: true,
    session: "s",
    authorization: "Bearer x",
    nested: { secret: "s", scriptCode: "x", safe: "token=topsecretvalue", ok: "yes" },
  });
  assert.equal(cleaned.folder, "inbox");
  assert.equal(cleaned.description, "Read messages");
  assert.equal(cleaned.format, "json");
  assert.equal(cleaned.platform, "web");
  assert.equal(cleaned.nested.ok, "yes");
  assert.match(cleaned.nested.safe, /<redacted>/);
  const text = JSON.stringify(cleaned);
  for (const word of [
    "topsecretvalue",
    "password",
    "cookie",
    "localStorage",
    "formData",
    "autoRun",
    "permissions",
    "handler",
    "function",
    "keychain",
    "authorization",
    "recordedSteps",
    "scriptCode",
  ])
    assert.ok(!text.includes(word), `sanitized value must not contain ${word}`);
  assert.ok(!text.includes('"code"'));
  assert.ok(!text.includes('"session"'));
  assert.ok(!text.includes('"token"'));
  assert.ok(!text.includes('"secret"'));

  const ability = {
    name: "read-inbox",
    site: "example.com",
    description: "Read messages; token=topsecretvalue",
    effect: "read",
    inputs: {
      type: "object",
      properties: {
        folder: { type: "string" },
        token: { type: "string" },
        format: { type: "string" },
        autoRun: { type: "boolean" },
      },
      required: ["folder", "token"],
    },
    outputs: { type: "object", properties: { items: { type: "array" } } },
    preconditions: { minRole: "user", session: "x" },
    writes: [],
    ways: ["api", "steps"],
    digest: "sha256:abc",
  };
  const publicFace = sanitizePublicAbility(ability);
  assert.equal(publicFace.name, "read-inbox");
  assert.equal(publicFace.effect, "read");
  assert.deepEqual(publicFace.ways, ["api", "steps"]);
  assert.deepEqual(publicFace.inputs.properties, {
    folder: { type: "string" },
    format: { type: "string" },
  });
  assert.deepEqual(publicFace.inputs.required, ["folder"]);
  assert.ok(!JSON.stringify(publicFace).includes("topsecretvalue"));
  assert.ok(!JSON.stringify(publicFace).includes('"token"'));
  assert.ok(!JSON.stringify(publicFace).includes('"autoRun"'));
  assert.ok(!JSON.stringify(publicFace).includes('"session"'));
  assert.equal(sanitizePublicAbility({ ...ability, name: "" }), undefined);
  assert.equal(sanitizePublicAbility({ ...ability, digest: "" }), undefined);
});

test("collectSiteCapabilities reads public abilities/notes for selected domains only", async (t) => {
  const siteHome = await mkdtemp(join(tmpdir(), "graft-site-home-"));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = siteHome;
  t.after(async () => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
    await rm(siteHome, { recursive: true, force: true });
  });
  const siteDir = join(siteHome, "sites", "example.com");
  await mkdir(join(siteDir, "abilities"), { recursive: true });
  await writeFile(
    join(siteDir, "abilities", "read-inbox.json"),
    JSON.stringify({
      name: "read-inbox",
      site: "example.com",
      description: "Read messages",
      effect: "read",
      inputs: {
        type: "object",
        properties: {
          folder: { type: "string" },
          token: { type: "string" },
          format: { type: "string" },
        },
      },
      ways: [{ kind: "api", operation: "listMessages" }],
    }),
  );
  await writeFile(
    join(siteDir, "notes.json"),
    JSON.stringify({
      facts: [
        { kind: "quirk", key: "polling", value: "Checkout refreshes slowly" },
        { kind: "selector", key: "login", value: "form.login" },
        { kind: "quirk", key: "token", value: "abc" },
        { kind: "quirk", key: "hint", value: "use token=topsecretvalue here" },
      ],
    }),
  );
  const sites = await collectSiteCapabilities([
    { url: "https://www.example.com/login" },
    { url: "https://www.example.com/again" },
    { url: "https://other.example.org/" },
  ]);
  assert.equal(sites.length, 1);
  assert.equal(sites[0].site, "example.com");
  assert.equal(sites[0].abilities.length, 1);
  assert.equal(sites[0].abilities[0].name, "read-inbox");
  assert.deepEqual(sites[0].abilities[0].inputs.properties, {
    folder: { type: "string" },
    format: { type: "string" },
  });
  assert.ok(!JSON.stringify(sites[0]).includes("topsecretvalue"));
  const noteKeys = sites[0].notes.map((note) => note.key);
  assert.ok(noteKeys.includes("polling"));
  assert.ok(noteKeys.includes("login"));
  assert.ok(!noteKeys.includes("token"));
  const hint = sites[0].notes.find((note) => note.key === "hint");
  assert.match(hint.value, /<redacted>/);
  assert.ok(!JSON.stringify(sites[0]).includes("topsecretvalue"));
});

test("buildTabSendBody validates the protocol schema and preview summarizes counts", () => {
  const tabs = [{ url: "https://example.com/login", title: "Sign in", active: true }];
  const sites = [
    {
      site: "example.com",
      abilities: [
        {
          name: "read-inbox",
          site: "example.com",
          effect: "read",
          inputs: {},
          ways: ["api"],
          digest: "d",
        },
      ],
      notes: [{ kind: "quirk", key: "polling", value: "slow" }],
    },
  ];
  const body = buildTabSendBody({ from: "laptop", tabs, sites });
  assert.equal(body.from, "laptop");
  assert.equal(body.tabs.length, 1);
  const preview = tabSendPreview({ from: "laptop", tabs, sites });
  assert.deepEqual(preview.summary, { tabs: 1, abilities: 1, notes: 1 });
  assert.equal(preview.tabs[0].url, "https://example.com/login");
  assert.throws(() => buildTabSendBody({ tabs: [{ url: "javascript:alert(1)" }], sites: [] }));
  assert.throws(() =>
    buildTabSendBody({
      tabs,
      sites: [
        {
          site: "example.com",
          abilities: [
            {
              name: "bad",
              site: "example.com",
              effect: "nuke",
              inputs: {},
              ways: ["api"],
              digest: "d",
            },
          ],
          notes: [],
        },
      ],
    }),
  );
  assert.throws(() =>
    buildTabSendBody({ tabs: [{ url: "https://a.test/", cookies: [] }], sites: [] }),
  );
});

test("named remote targets resolve through graft remote config without leaking tokens", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-remotes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = await addRemote(
    { name: "laptop", url: "wss://graft.example.test", token: "remote-token-secret" },
    dir,
  );
  assert.equal(entry.url, "wss://graft.example.test/core/v1");
  const target = await resolveHostTarget("laptop", { dataDir: dir, env: {} });
  assert.equal(target.name, "laptop");
  assert.equal(target.endpoint, "wss://graft.example.test/core/v1");
  assert.equal(target.token, "remote-token-secret");
  assert.equal(target.invite, true);
  await assert.rejects(resolveHostTarget("missing", { dataDir: dir, env: {} }), (error) => {
    assert.match(error.message, /Unknown remote "missing"/);
    assert.match(error.message, /graft remote add/);
    assert.ok(!error.message.includes("remote-token-secret"));
    return true;
  });
});
