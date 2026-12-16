// Structured checkout order payloads: validation, total comparison and approval bookkeeping.
import assert from "node:assert/strict";
import test from "node:test";
import { handoffMeta, orderMeta, orderTotalChanged, parseOrderAmount } from "@browserkit/protocol";
import {
  clearApprovedOrders,
  forgetApprovedOrder,
  orderChangeForHandoff,
  rememberApprovedOrder,
  sameOrderTotal,
} from "../dist/native-browser-order-guard.js";

const ORDER = {
  items: ["Notebook", { name: "Pen", quantity: 2, price: "$2.00" }],
  quantities: [1, 2],
  fees: { handling: "$1.00" },
  tax: "$3.50",
  shipping: "$5.00",
  total: "$42.10",
};

test("handoffMeta keeps a bounded structured order and refuses malformed ones", () => {
  assert.deepEqual(
    handoffMeta({ kind: "cliff-edge", actionLabel: "Pay $42.10", order: ORDER }).order,
    ORDER,
  );
  assert.equal(handoffMeta({ kind: "auth" }).order, undefined);
  assert.equal(orderMeta(undefined), undefined);
  assert.throws(() => orderMeta({}), /must include at least one of/);
  assert.throws(() => orderMeta({ items: "one" }), /INVALID_INPUT: bu\.handoff order/);
  assert.throws(() => orderMeta({ items: ["x".repeat(161)] }), /INVALID_INPUT: bu\.handoff order/);
});

test("totals compare numerically across formats and flag changed totals", () => {
  assert.equal(parseOrderAmount("$1,299.50"), 1299.5);
  assert.equal(parseOrderAmount("₹42,10"), 42.1);
  assert.equal(parseOrderAmount(42), 42);
  assert.equal(orderTotalChanged({ total: "$42.10" }, { total: "42.1" }), false);
  assert.equal(orderTotalChanged({ total: "$42.10" }, { total: "$50.00" }), true);
  assert.equal(orderTotalChanged({ total: "$10" }, { total: "€10" }), true);
  assert.equal(orderTotalChanged({ total: "$42.10" }, {}), false);
  assert.equal(sameOrderTotal("₹1,299.00", 1299), true);
});

test("an approved total is remembered and a later different order flags the prior total", () => {
  clearApprovedOrders();
  rememberApprovedOrder(7, { total: "$42.10" });
  assert.equal(orderChangeForHandoff(7, { total: "$42.10" }), undefined);
  assert.equal(orderChangeForHandoff(7, { total: "$44.10" }), "$42.10");
  assert.equal(orderChangeForHandoff(8, { total: "$44.10" }), undefined);
  forgetApprovedOrder(7);
  assert.equal(orderChangeForHandoff(7, { total: "$44.10" }), undefined);
});
