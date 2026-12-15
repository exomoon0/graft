// Explicit browser identity in the site runtime: exported sessions are scoped per profile
// (never borrowed across identities or from the legacy unscoped file), page cells carry the
// browser selector on every bridge run under an identity-scoped page session, execution
// refuses when verifyBrowser fails after auth preparation, and watch seen-state is scoped by
// identity. Pure node with the fixture shop model and fake bridges; no real browser.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSiteModel, parseCapture, siteMapper, watch } from "../dist/index.js";
import { initialSession } from "../dist/runtime/client-helpers.js";
import { readSession, writeSession } from "../dist/registry.js";
import { pageSessionFor } from "../dist/runtime/transports.js";
import { startFixtureSite } from "./fixture-site.mjs";
import { browseShop, tempHome } from "./helpers.mjs";

const IDENTITY_A = "11111111-aaaa-4111-8111-111111111111";
const IDENTITY_B = "22222222-bbbb-4222-8222-222222222222";

async function shop(t) {
  const site = await startFixtureSite();
  t.after(() => site.close());
  const recorder = await browseShop(site.origin);
  const { model } = await buildSiteModel(parseCapture(JSON.stringify(recorder.har()), "flow"), {
    site: new URL(site.origin).host,
  });
  return { site, model };
}

const sessionFor = (site, browserIdentity, marker) => ({
  site,
  savedAt: new Date().toISOString(),
  browserIdentity,
  cookies: [{ name: "sid", value: marker, domain: "shop.example.com", path: "/" }],
});

test("exported sessions are scoped per browser identity and never borrowed across profiles", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "site-to-api-identity-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previous = process.env.SITE_TO_API_HOME;
  process.env.SITE_TO_API_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.SITE_TO_API_HOME;
    else process.env.SITE_TO_API_HOME = previous;
  });
  const site = "shop.example.com";
  await writeSession(sessionFor(site, IDENTITY_A, "a-token"));
  // Legacy unscoped session, as an older unscoped export would have left it.
  await writeSession({
    site,
    savedAt: new Date().toISOString(),
    cookies: [{ name: "sid", value: "legacy", domain: "shop.example.com", path: "/" }],
  });

  const model = { site };
  // Profile A loads its own session; profile B gets none (not A's, not the legacy one).
  assert.equal(
    (await initialSession(model, { browserIdentity: IDENTITY_A }))?.cookies[0].value,
    "a-token",
  );
  assert.equal(await initialSession(model, { browserIdentity: IDENTITY_B }), undefined);
  assert.equal((await readSession(site))?.cookies[0].value, "legacy", "unscoped reads stay legacy");
  assert.equal((await readSession(site, IDENTITY_A))?.cookies[0].value, "a-token");
  assert.equal(await readSession(site, IDENTITY_B), undefined);

  // An explicit session from another profile is refused outright.
  await assert.rejects(
    () =>
      initialSession(model, {
        browserIdentity: IDENTITY_B,
        session: sessionFor(site, IDENTITY_A, "a-token"),
      }),
    /different browser profile/,
  );
});

function fakeBridge(seen) {
  return {
    run: async (_code, options) => {
      seen.push(options);
      return {
        status: 200,
        headers: {},
        json: { items: [{ id: 1, profile: options?.browser ?? "none" }] },
      };
    },
    status: async () => ({ browsers: 2 }),
    close: () => undefined,
  };
}

test("page cells carry the browser selector and an identity-scoped page session, per profile", async (t) => {
  await tempHome(t);
  const { model } = await shop(t);
  for (const [browser, identity] of [
    ["profile-a", IDENTITY_A],
    ["profile-b", IDENTITY_B],
  ]) {
    const seen = [];
    const api = await siteMapper(model.site, {
      model,
      transport: "page",
      session: false,
      browser,
      browserIdentity: identity,
      account: identity,
      bridge: async () => fakeBridge(seen),
    });
    const value = await api.call("listProducts", { limit: 1 });
    assert.equal(value.items[0].profile, browser, `${browser} got its own record`);
    assert.ok(seen.length >= 1, "bridge ran the page call");
    for (const options of seen) {
      assert.equal(options.browser, browser);
      assert.equal(options.session, pageSessionFor(identity));
    }
  }
  assert.notEqual(pageSessionFor(IDENTITY_A), pageSessionFor(IDENTITY_B));
});

test("execution refuses when the scoped browser disconnects between auth and execution", async (t) => {
  await tempHome(t);
  const { model } = await shop(t);
  const seen = [];
  let verified = 0;
  const api = await siteMapper(model.site, {
    model,
    transport: "page",
    session: false,
    browser: "profile-a",
    browserIdentity: IDENTITY_A,
    bridge: async () => fakeBridge(seen),
    verifyBrowser: async () => {
      verified += 1;
      throw new Error("BROWSER_UNAVAILABLE: profile-a disconnected");
    },
  });
  await assert.rejects(() => api.call("listProducts", { limit: 1 }), /disconnected/);
  assert.ok(verified >= 1, "the identity was re-verified before execution");
  assert.equal(seen.length, 0, "nothing reached the bridge after the disconnect");
});

test("watch seen-state is scoped by browser identity", async (t) => {
  await tempHome(t);
  const { model } = await shop(t);
  const pageTransport = (items) => ({
    name: "page",
    async send() {
      return { status: 200, headers: {}, json: { items } };
    },
  });
  const base = { model, transport: "page", session: false, name: "orders" };
  const firstA = await watch(
    model.site,
    "listProducts",
    { limit: 2 },
    {
      ...base,
      browserIdentity: IDENTITY_A,
      transports: { page: pageTransport([{ id: 1 }]) },
    },
  );
  assert.equal(firstA.first, true);
  // Same op/params for profile B: its own seen file, so this is still a first check there.
  const firstB = await watch(
    model.site,
    "listProducts",
    { limit: 2 },
    {
      ...base,
      browserIdentity: IDENTITY_B,
      transports: { page: pageTransport([{ id: 1 }]) },
    },
  );
  assert.equal(firstB.first, true, "profile-b does not inherit profile-a's seen state");
  const againB = await watch(
    model.site,
    "listProducts",
    { limit: 2 },
    {
      ...base,
      browserIdentity: IDENTITY_B,
      transports: { page: pageTransport([{ id: 1 }, { id: 2 }]) },
    },
  );
  assert.equal(againB.first, false);
  assert.deepEqual(
    againB.new.map((item) => item.id),
    [2],
  );
});
