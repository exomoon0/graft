// Focused unit tests for G16 compiled ID-keyed answer join and once-per-handle session write gate.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionWriteGate, compileAnswerJoin, runCompiledAnswerJoin } from "../dist/answer-join.js";

const NOW = Date.parse("2026-12-29T10:00:00.000Z");

test("compileAnswerJoin produces a frozen plan with deterministic digest and rejects bad keys", () => {
  const spec = {
    id: "order-payment-refund",
    anchorId: "orders",
    anchorContext: "shop.example.com",
    anchorOperation: "listOrders",
    anchorScopes: ["orders:read"],
    anchorKey: "orderId",
    sources: [
      {
        id: "payments",
        context: "payments.example.com",
        operation: "getPaymentsById",
        scopes: ["payments:read"],
        key: "id",
        fromKey: "paymentId",
      },
      {
        id: "refunds",
        context: "payments.example.com",
        operation: "getRefundsByPayment",
        scopes: ["refunds:read"],
        key: "paymentId",
        fromKey: "payments.id",
      },
    ],
    compare: [{ left: "orders.amount", right: "payments.captured", field: "captured_amount" }],
  };
  const planA = compileAnswerJoin(spec);
  const planB = compileAnswerJoin(spec);
  assert.equal(planA.digest, planB.digest);
  assert.equal(Object.isFrozen(planA), true);
  assert.equal(Object.isFrozen(planA.sources), true);

  assert.throws(
    () => compileAnswerJoin({ ...spec, anchorKey: "customer_name" }),
    /cannot match by customer name alone/i,
  );
  assert.throws(
    () =>
      compileAnswerJoin({
        ...spec,
        sources: [{ ...spec.sources[0], key: "fullName" }],
      }),
    /cannot match by customer name alone/i,
  );
  assert.throws(
    () =>
      compileAnswerJoin({
        ...spec,
        sources: [
          { ...spec.sources[0], fromKey: "later.id" },
          { ...spec.sources[1], id: "later" },
        ],
      }),
    /unknown or later source/i,
  );
});

test("runCompiledAnswerJoin enforces scopes, distinguishes missing vs unavailable, and preserves mismatches", async () => {
  const plan = compileAnswerJoin({
    id: "woo-stripe",
    anchorId: "orders",
    anchorContext: "shop.example.com",
    anchorOperation: "getOrders",
    anchorScopes: ["orders:read"],
    anchorKey: "orderId",
    maxAgeMs: 60_000,
    sources: [
      {
        id: "payments",
        context: "payments.example.com",
        operation: "getPayments",
        scopes: ["payments:read"],
        key: "id",
        fromKey: "paymentId",
      },
      {
        id: "refunds",
        context: "payments.example.com",
        operation: "getRefunds",
        scopes: ["refunds:read"],
        key: "paymentId",
        fromKey: "payments.id",
      },
      {
        id: "fraud",
        context: "risk.example.com",
        operation: "getScores",
        scopes: ["risk:read"],
        key: "paymentId",
        fromKey: "paymentId",
      },
    ],
    compare: [{ left: "orders.total", right: "payments.captured", field: "total_vs_captured" }],
  });

  const invoked = [];
  const result = await runCompiledAnswerJoin(
    plan,
    async (req) => {
      invoked.push([req.id, req.keys]);
      if (req.id === "orders") {
        return {
          fetchedAt: "2026-12-29T09:59:30.000Z",
          rows: [
            { orderId: "o-1", paymentId: "pay_1", total: 100 },
            { orderId: "o-2", paymentId: "pay_2", total: 40 },
          ],
        };
      }
      if (req.id === "payments") {
        return {
          fetchedAt: "2026-12-29T09:58:00.000Z",
          rows: [{ id: "pay_1", captured: 90 }],
        };
      }
      if (req.id === "refunds") {
        throw new Error("502 Bad Gateway");
      }
      return [];
    },
    {
      anchorKeys: ["o-1", "o-2"],
      grantedScopes: ["orders:read", "payments:read", "refunds:read"],
      allowedContexts: ["shop.example.com", "payments.example.com"],
      now: NOW,
    },
  );

  assert.equal(result.models, 0);
  assert.deepEqual(
    invoked.map(([id]) => id),
    ["orders", "payments", "refunds"],
    "forbidden fraud source must never be invoked",
  );
  assert.deepEqual(invoked[1][1], ["pay_1", "pay_2"]);
  assert.equal(result.freshness.stale, true);
  assert.deepEqual(
    result.unavailableSources.map((s) => [s.id, s.status]),
    [
      ["refunds", "unavailable"],
      ["fraud", "forbidden"],
    ],
  );

  const [o1, o2] = result.records;
  assert.equal(o1.status, "partial");
  assert.deepEqual(o1.missing, []);
  assert.deepEqual(o1.unavailable, ["refunds", "fraud"]);
  assert.equal(o1.mismatches.length, 1);
  assert.deepEqual(o1.mismatches[0].sources, { orders: 100, payments: 90 });

  assert.equal(o2.status, "unavailable");
  assert.deepEqual(o2.missing, ["payments"]);
  assert.deepEqual(o2.unavailable, ["refunds", "fraud"]);
});

test("SessionWriteGate enforces once-per-handle semantics and binding checks", async () => {
  let clock = NOW;
  const gate = new SessionWriteGate({ now: () => clock, defaultTtlMs: 30_000 });
  const base = {
    sessionId: "sess-1",
    operation: "refundPayment",
    context: "payments.example.com",
    targetId: "pay_1",
    payloadDigest: "sha256:abc",
  };

  const issued = gate.issue(base);
  assert.equal(issued.state, "issued");

  assert.equal(gate.consume({ ...base, handle: "wh_missing" }).code, "HANDLE_UNKNOWN");
  assert.equal(
    gate.consume({ ...base, handle: issued.handle, sessionId: "sess-2" }).code,
    "HANDLE_SESSION_MISMATCH",
  );
  assert.equal(
    gate.consume({ ...base, handle: issued.handle, targetId: "pay_2" }).code,
    "HANDLE_BINDING_MISMATCH",
  );
  assert.equal(
    gate.consume({ ...base, handle: issued.handle, payloadDigest: "sha256:other" }).code,
    "HANDLE_PAYLOAD_MISMATCH",
  );

  let runs = 0;
  const first = await gate.execute({ ...base, handle: issued.handle }, async () => {
    runs += 1;
    return { refunded: true };
  });
  assert.equal(first.ok, true);
  assert.equal(runs, 1);
  assert.equal(gate.status(issued.handle, "sess-1").state, "sent");
  assert.equal(gate.status(issued.handle, "sess-1").outcome, "applied");
  assert.equal(gate.status(issued.handle, "sess-2"), undefined);

  const second = await gate.execute({ ...base, handle: issued.handle }, async () => {
    runs += 1;
    return { refunded: true };
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, "HANDLE_ALREADY_USED");
  assert.equal(runs, 1);

  // Cancelled handle refuses execution.
  const cancelled = gate.issue(base);
  assert.equal(gate.cancel(cancelled.handle, "sess-2"), false);
  assert.equal(gate.cancel(cancelled.handle, "sess-1"), true);
  assert.equal(gate.consume({ ...base, handle: cancelled.handle }).code, "HANDLE_CANCELLED");

  // Expired handle refuses execution.
  const expiring = gate.issue({ ...base, ttlMs: 1_000 });
  clock += 1_500;
  assert.equal(gate.consume({ ...base, handle: expiring.handle }).code, "HANDLE_EXPIRED");

  // Failed write does not reset handle back to issued.
  const failing = gate.issue(base);
  await assert.rejects(
    gate.execute({ ...base, handle: failing.handle }, async () => {
      throw new Error("network dropped");
    }),
    /network dropped/,
  );
  assert.equal(gate.status(failing.handle, "sess-1").state, "sent");
  assert.equal(gate.status(failing.handle, "sess-1").outcome, "unknown");
  assert.equal(gate.consume({ ...base, handle: failing.handle }).code, "HANDLE_ALREADY_USED");
});
