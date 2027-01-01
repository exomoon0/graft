// Focused unit tests for G16 Live Joins (browser.join.live and site.pipe {liveJoin}).
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { browserDemoClawsApi } from "../dist/code-api-demo-claws.js";
import {
  assertSafeJoinKey,
  isNameOnlyJoinKey,
  isSourcePermitted,
  joinRows,
  liveJoinRows,
} from "../dist/native-browser-join.js";

const plain = (value) => JSON.parse(JSON.stringify(value));

const NOW = Date.parse("2026-12-29T10:00:00.000Z");

test("name-only keys are refused across join helpers", () => {
  for (const bad of [
    "name",
    "customerName",
    "customer_name",
    "full_name",
    "fullName",
    "buyer_name",
    "displayName",
    "order.customer_name",
  ]) {
    assert.equal(isNameOnlyJoinKey(bad), true, bad);
    assert.throws(() => assertSafeJoinKey(bad), /cannot match by customer name alone/i, bad);
    assert.throws(
      () => joinRows([{ [bad]: "Ada" }], [{ [bad]: "Ada" }], { on: bad }),
      /INVALID_INPUT/,
    );
  }
  assert.equal(isNameOnlyJoinKey("orderId"), false);
  assert.equal(isNameOnlyJoinKey("customer_id"), false);
  assert.equal(assertSafeJoinKey("payment_id"), "payment_id");
});

test("permission scoping validates both allowedContexts and grantedScopes", () => {
  assert.deepEqual(
    isSourcePermitted(
      { id: "payments", context: "payments.example.com", scopes: ["payments:read"] },
      ["orders:read", "payments:read"],
      ["shop.example.com", "payments.example.com"],
    ),
    { ok: true },
  );
  const badScope = isSourcePermitted(
    { id: "payments", context: "payments.example.com", scopes: ["payments:read"] },
    ["orders:read"],
  );
  assert.equal(badScope.ok, false);
  assert.match(badScope.reason, /PERMISSION_DENIED.*payments:read/);

  const badContext = isSourcePermitted(
    { id: "payments", context: "evil.example.com", scopes: [] },
    undefined,
    ["shop.example.com"],
  );
  assert.equal(badContext.ok, false);
  assert.match(badContext.reason, /PERMISSION_DENIED.*allowedContexts/);
});

test("liveJoinRows joins order -> payment -> refund across contexts with freshness and mismatches", () => {
  const orders = [
    { orderId: "o-1", paymentId: "pay_1", amount: 100 },
    { orderId: "o-2", paymentId: "pay_2", amount: 50 },
    { orderId: "o-3", paymentId: "pay_3", amount: 75 },
    { orderId: "o-4", paymentId: "pay_4", amount: 25 },
  ];
  const result = liveJoinRows(
    orders,
    {
      payments: {
        id: "payments",
        status: "ok",
        fetchedAt: "2026-12-29T09:59:00.000Z",
        rows: [
          { id: "pay_1", captured: 95, amount: 95, status: "captured" },
          // o-2 has no payment match (missing, NOT unavailable)
          // o-3 has ambiguous duplicate payment matches
          { id: "pay_3", captured: 75, status: "captured" },
          { id: "pay_3", captured: 75, status: "duplicate" },
          { id: "pay_4", captured: 25, status: "captured" },
        ],
      },
      refunds: {
        id: "refunds",
        status: "ok",
        fetchedAt: "2026-12-29T09:50:00.000Z",
        rows: [
          { paymentId: "pay_1", refunded: 10 },
          { paymentId: "pay_4", refunded: 0 },
        ],
      },
    },
    {
      anchorKey: "orderId",
      anchorSource: "orders",
      anchorFetchedAt: "2026-12-29T09:59:30.000Z",
      grantedScopes: ["orders:read", "payments:read", "refunds:read"],
      allowedContexts: ["shop.example.com", "payments.example.com"],
      now: NOW,
      maxAgeMs: 5 * 60 * 1000,
      sources: [
        {
          id: "payments",
          context: "payments.example.com",
          key: "id",
          fromKey: "paymentId",
          scopes: ["payments:read"],
          fields: ["id", "captured", "amount", "status"],
        },
        {
          id: "refunds",
          context: "payments.example.com",
          key: "paymentId",
          fromKey: "payments.id",
          scopes: ["refunds:read"],
          fields: ["paymentId", "refunded"],
        },
      ],
      compare: [{ left: "orders.amount", right: "payments.captured", field: "captured_amount" }],
    },
  );

  assert.equal(result.models, 0);
  assert.equal(result.freshness.stale, true);
  assert.equal(result.freshness.oldestAgeMs, 10 * 60 * 1000);
  assert.equal(result.freshness.newestAgeMs, 30 * 1000);
  assert.deepEqual(result.unavailableSources, []);

  assert.deepEqual(result.summary, {
    total: 4,
    complete: 2,
    partial: 0,
    missing: 1,
    ambiguous: 1,
    unavailable: 0,
    mismatches: 2,
    stale: true,
  });

  const o1 = result.records[0];
  assert.equal(o1.status, "complete");
  assert.equal(o1.sourceFields.orders.amount, 100);
  assert.equal(o1.sourceFields.payments.captured, 95);
  assert.equal(o1.sourceFields.refunds.refunded, 10);
  assert.equal(o1.mismatches.length, 2);
  assert.deepEqual(o1.mismatches[0].sources, { orders: 100, payments: 95 });
  assert.deepEqual(o1.mismatches[1].sources, { orders: 100, payments: 95 });

  const o2 = result.records[1];
  assert.equal(o2.status, "missing");
  assert.deepEqual(o2.missing, ["payments", "refunds"]);
  assert.deepEqual(o2.unavailable, []);

  const o3 = result.records[2];
  assert.equal(o3.status, "ambiguous");
  assert.deepEqual(o3.ambiguous, ["payments"]);
  assert.equal(Array.isArray(o3.sourceFields.payments), true);
  assert.equal(o3.sourceFields.payments.length, 2);
});

test("liveJoinRows distinguishes no-match (missing) from unavailable and forbidden sources", () => {
  const result = liveJoinRows(
    [{ orderId: "o-1", paymentId: "pay_1" }],
    {
      payments: { id: "payments", status: "ok", rows: [] },
      refunds: { id: "refunds", status: "unavailable", error: "503 Service Unavailable" },
      ledger: { id: "ledger", status: "ok", rows: [{ paymentId: "pay_1", net: 90 }] },
    },
    {
      anchorKey: "orderId",
      grantedScopes: ["payments:read", "refunds:read"],
      sources: [
        { id: "payments", key: "id", fromKey: "paymentId", scopes: ["payments:read"] },
        { id: "refunds", key: "paymentId", fromKey: "paymentId", scopes: ["refunds:read"] },
        { id: "ledger", key: "paymentId", fromKey: "paymentId", scopes: ["ledger:read"] },
      ],
    },
  );

  const rec = result.records[0];
  assert.equal(rec.status, "unavailable");
  assert.deepEqual(rec.missing, ["payments"]);
  assert.deepEqual(rec.unavailable, ["refunds", "ledger"]);
  assert.equal(rec.sourceFields.ledger, null);
  assert.deepEqual(
    result.unavailableSources.map((s) => [s.id, s.status]),
    [
      ["refunds", "unavailable"],
      ["ledger", "forbidden"],
    ],
  );
});

test("site.pipe {liveJoin} never invokes forbidden sources and returns zero-model provenance", async () => {
  const called = [];
  const context = vm.createContext({
    setTimeout,
    URL,
    __helpTopics: {},
    __siteBase: {},
    __siteL2: {
      call: async (host, op) => {
        called.push([host, op]);
        if (op === "orders") return [{ orderId: "o-1", paymentId: "pay_1", amount: 80 }];
        if (op === "payments") {
          return {
            rows: [{ id: "pay_1", captured: 80 }],
            fetchedAt: "2026-12-29T09:59:50.000Z",
          };
        }
        if (op === "refunds") throw new Error("UPSTREAM: timeout");
        if (op === "secret") return [{ paymentId: "pay_1", margin: 99 }];
        return [];
      },
    },
    site: {},
    browser: {},
    artifact: async () => undefined,
  });
  vm.runInContext(browserDemoClawsApi, context);

  const out = await vm.runInContext(
    `site.pipe([
      {call: ['shop.example.com', 'orders']},
      {liveJoin: {
        anchorKey: 'orderId',
        anchorSource: 'orders',
        grantedScopes: ['payments:read', 'refunds:read'],
        allowedContexts: ['shop.example.com', 'payments.example.com'],
        now: ${NOW},
        sources: [
          {id: 'payments', context: 'payments.example.com', call: ['payments.example.com', 'payments'], key: 'id', fromKey: 'paymentId', scopes: ['payments:read']},
          {id: 'refunds', context: 'payments.example.com', call: ['payments.example.com', 'refunds'], key: 'paymentId', fromKey: 'paymentId', scopes: ['refunds:read']},
          {id: 'secret', context: 'admin.example.com', call: ['admin.example.com', 'secret'], key: 'paymentId', fromKey: 'paymentId', scopes: ['admin:read']},
        ],
      }},
    ])`,
    context,
  );

  assert.equal(out.models, 0);
  assert.deepEqual(called, [
    ["shop.example.com", "orders"],
    ["payments.example.com", "payments"],
    ["payments.example.com", "refunds"],
  ]);
  assert.equal(out.liveJoin.records[0].status, "partial");
  assert.deepEqual(plain(out.liveJoin.records[0].unavailable), ["refunds", "secret"]);
  assert.equal(out.liveJoin.records[0].sourceFields.payments.captured, 80);

  assert.throws(
    () =>
      vm.runInContext(
        `browser.join.live([{customer_name: 'Ada'}], {}, {anchorKey: 'customer_name', sources: []})`,
        context,
      ),
    /cannot match by customer name alone/i,
  );
});

test("links are inferred by default and verified only by changed-input probes, with drift diagnosis", async () => {
  const { diagnoseLinkDrift } = await import("../dist/native-browser-join.js");
  const anchor = [{ order_id: "o1", total: 5 }];
  const run = (probes, payRow) =>
    liveJoinRows(
      anchor,
      {
        pay: { id: "pay", status: "ok", rows: [payRow], fetchedAt: NOW },
        refund: {
          id: "refund",
          status: "ok",
          rows: [{ order_id: "o1", refunded: 0 }],
          fetchedAt: NOW,
        },
        ledger: {
          id: "ledger",
          status: "ok",
          rows: [{ order_id: "o1", settled: true }],
          fetchedAt: NOW,
        },
      },
      {
        anchorKey: "order_id",
        anchorSource: "orders",
        anchorEntity: "order",
        now: NOW,
        sources: [
          { id: "pay", key: "order_id", entity: "payment", ...(probes ? { probes } : {}) },
          { id: "refund", key: "order_id", fromKey: "pay.order_id", entity: "refund" },
          { id: "ledger", key: "order_id", fromKey: "refund.order_id", entity: "ledger_entry" },
        ],
      },
    );
  const base = run(undefined, { order_id: "o1", amount: 5 });
  assert.equal(base.records[0].links[0].basis, "inferred");
  assert.equal(base.records[0].links[0].fromEntity, "order");
  assert.equal(base.records[0].links[0].entity, "payment");
  assert.equal(base.records[0].links[0].evidence.probes, 0);
  assert.equal(base.records[0].links[1].from, "pay");
  assert.equal(base.records[0].links[1].fromEntity, "payment");
  assert.equal(base.records[0].links[1].entity, "refund");

  const good = run(
    [
      { input: "a", rowKey: "a" },
      { input: "b", rowKey: "b" },
    ],
    { order_id: "o1", amount: 5 },
  );
  assert.equal(good.records[0].links[0].basis, "verified");

  const bad = run(
    [
      { input: "a", rowKey: "a" },
      { input: "b", rowKey: "zzz" },
    ],
    { order_id: "o1", amount: 5 },
  );
  assert.equal(bad.records[0].links[0].basis, "inferred");

  const undefProbe = run(
    [
      { input: undefined, rowKey: undefined },
      { input: "a", rowKey: "a" },
    ],
    { order_id: "o1", amount: 5 },
  );
  assert.equal(undefProbe.records[0].links[0].basis, "inferred");

  const drifted = run(undefined, { order_id: "o1", amt: 5 });
  const diag = diagnoseLinkDrift(drifted, base.shapes);
  assert.deepEqual(diag.drifted, [{ source: "pay", added: ["amt"], removed: ["amount"] }]);
  assert.equal(diag.invalidatedLinks[0].basis, "stale");
  assert.equal(diag.invalidatedLinks[1].basis, "stale");
  assert.equal(diag.invalidatedLinks[1].reason, "shape of 'pay' drifted");
  assert.equal(diag.invalidatedLinks[2].basis, "stale");
  assert.match(diag.invalidatedLinks[2].reason, /upstream shape/i);
  assert.deepEqual(diag.affectedConsumers, ["pay", "refund", "ledger"]);
  assert.deepEqual(diagnoseLinkDrift(base, base.shapes).drifted, []);

  // Sandbox exposure + discovery help text
  const context = vm.createContext({
    setTimeout,
    URL,
    __helpTopics: {},
    __siteBase: {},
    __siteL2: {},
    site: {},
    browser: {},
    artifact: async () => undefined,
  });
  vm.runInContext(browserDemoClawsApi, context);
  assert.equal(typeof context.browser.join.diagnoseDrift, "function");
  assert.match(context.__helpTopics.join, /diagnoseDrift/);
  assert.match(context.__helpTopics.join, /verified/);
  assert.match(context.__helpTopics.pipe, /probes/);
  const sandboxDiag = plain(context.browser.join.diagnoseDrift(drifted, base.shapes));
  assert.deepEqual(sandboxDiag.affectedConsumers, ["pay", "refund", "ledger"]);
});
