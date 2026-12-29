import assert from "node:assert/strict";
import test from "node:test";
import { checkBatchWriteRefusal, extractWriteContractHints } from "../dist/write-contract-hints.js";

test("extractWriteContractHints surfaces write fixed inputs and read-back expectations", () => {
  const hints = extractWriteContractHints([
    { name: "list_issues", effect: "read" },
    {
      name: "create_issue",
      effect: "write",
      fixedInputs: { repo: "exomoon0/graft" },
      readBackAbility: "get_issue",
    },
    { name: "close_issue", effect: "write" },
  ]);
  assert.deepEqual(hints, [
    {
      name: "create_issue",
      effect: "write",
      fixedInputs: { repo: "exomoon0/graft" },
      requiresReadBack: true,
      readBackAbility: "get_issue",
    },
    {
      name: "close_issue",
      effect: "write",
      fixedInputs: {},
      requiresReadBack: false,
    },
  ]);
});

test("checkBatchWriteRefusal blocks unopted write batches and allows read-only or opted-in batches", () => {
  const ops = [
    { name: "read_a", effect: "read" },
    { name: "write_b", effect: "write" },
    { name: "write_c", effect: "write" },
  ];
  const refused = checkBatchWriteRefusal(ops);
  assert.ok(refused);
  assert.equal(refused.refused, true);
  assert.equal(refused.code, "batch_write_refused");
  assert.deepEqual(refused.blockedOperations, ["write_b", "write_c"]);
  assert.equal(checkBatchWriteRefusal(ops, { allowWrites: true }), undefined);
  assert.equal(checkBatchWriteRefusal([{ name: "read_a", effect: "read" }]), undefined);
});
