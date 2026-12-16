// /approvals renders a structured checkout order summary and flags a changed total.
import assert from "node:assert/strict";
import test from "node:test";
import { approvalRows, startApprovalsServer } from "../dist/approvals.js";
import { approvalsHtml } from "../dist/approvals-html.js";
import { installAttention } from "../dist/attention-runtime.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLIENT = "6a1d6f0e-1b2c-4d5e-8f90-112233445566";
const ORDER = {
  items: ["Notebook", { name: "Pen", quantity: 2, price: "$2.00" }],
  quantities: [1, 2],
  fees: { handling: "$1.00" },
  tax: "$3.50",
  shipping: "$5.00",
  total: "$42.10",
};

test("approvalRows carries the structured order and prior total", () => {
  const entry = {
    id: "w1",
    state: "waiting",
    message: "Pay $42.10?",
    kind: "cliff-edge",
    since: new Date().toISOString(),
    tabId: 4,
    url: "https://shop.example.test/checkout",
    clientInstanceId: CLIENT,
    order: ORDER,
    previousTotal: "$39.00",
  };
  const [row] = approvalRows([entry], Date.now());
  assert.deepEqual(row.order, ORDER);
  assert.equal(row.previousTotal, "$39.00");
  assert.equal(row.kindLabel, "Your go-ahead");
});

test("the approvals page renders the order summary cleanly and flags a changed total", () => {
  const html = approvalsHtml();
  assert.match(html, /Order summary/);
  assert.match(html, /orderSummary\(e\.order, e\.previousTotal\)/);
  assert.match(html, /Total changed from the approved/);
  assert.match(html, /order-items/);
  assert.match(html, /order-total/);
  assert.match(html, /\.order-lines\{display:grid/);
  assert.match(html, /\.order-flag\{color:var\(--graft-needs\)/);
});

test("the state endpoint includes the order payload from a pending hand-off", async () => {
  const directory = await mkdtemp(join(tmpdir(), "approvals-order-"));
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => [
        {
          clientInstanceId: CLIENT,
          tabId: 12,
          url: "https://shop.example.test/checkout",
          handoff: {
            message: "Pay $42.10?",
            startedAt: Date.now(),
            kind: "cliff-edge",
            order: ORDER,
            previousTotal: "$39.00",
          },
        },
      ],
      answerHandoff: () => true,
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  const server = await startApprovalsServer({ waiting: runtime });
  try {
    const state = await (await fetch(`${server.origin}/approvals/state?t=${server.token}`)).json();
    assert.equal(state.count, 1);
    assert.deepEqual(state.entries[0].order, ORDER);
    assert.equal(state.entries[0].previousTotal, "$39.00");
  } finally {
    await server.close();
    runtime.close();
  }
});
