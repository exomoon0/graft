import assert from "node:assert/strict";
import test from "node:test";
import { commitOptimistic } from "../dist/index.js";

test("a reversible change applies before the RPC and reconciles on success", async () => {
  const order = [];
  let local = "old";
  const server = await commitOptimistic({
    kind: "reversible",
    applyOptimistic: () => {
      order.push("apply");
      local = "new";
    },
    commit: async () => {
      order.push("commit");
      assert.equal(local, "new", "optimistic value is visible while the RPC is in flight");
      return "server-value";
    },
    reconcile: (value) => order.push(`reconcile:${value}`),
  });
  assert.equal(server, "server-value");
  assert.deepEqual(order, ["apply", "commit", "reconcile:server-value"]);
});

test("a reversible change rolls back exactly once when the RPC fails", async () => {
  let local = "old";
  let rollbacks = 0;
  await assert.rejects(
    commitOptimistic({
      kind: "reversible",
      applyOptimistic: () => {
        local = "new";
      },
      rollback: () => {
        rollbacks += 1;
        local = "old";
      },
      commit: async () => {
        throw new Error("daemon refused");
      },
    }),
    /daemon refused/,
  );
  assert.equal(local, "old");
  assert.equal(rollbacks, 1);
});

test("rollback and reconcile failures never mask the commit outcome", async () => {
  await assert.rejects(
    commitOptimistic({
      kind: "reversible",
      applyOptimistic: () => undefined,
      rollback: () => {
        throw new Error("rollback broke");
      },
      commit: async () => {
        throw new Error("commit broke");
      },
    }),
    /commit broke/,
  );
  const value = await commitOptimistic({
    kind: "reversible",
    applyOptimistic: () => undefined,
    commit: async () => "ok",
    reconcile: () => {
      throw new Error("reconcile broke");
    },
  });
  assert.equal(value, "ok", "a committed change stays committed when reconcile fails");
});

for (const kind of ["confirm", "irreversible"]) {
  test(`a ${kind} change is never applied optimistically`, async () => {
    const order = [];
    const value = await commitOptimistic({
      kind,
      applyOptimistic: () => order.push("apply"),
      commit: async () => {
        order.push("commit");
        return "done";
      },
      applyConfirmed: (serverValue) => order.push(`confirmed:${serverValue}`),
    });
    assert.equal(value, "done");
    assert.deepEqual(order, ["commit", "confirmed:done"]);
  });

  test(`a ${kind} change applies nothing when the RPC fails`, async () => {
    let applied = false;
    await assert.rejects(
      commitOptimistic({
        kind,
        applyOptimistic: () => {
          applied = true;
        },
        commit: async () => {
          throw new Error("refused");
        },
      }),
      /refused/,
    );
    assert.equal(applied, false);
  });
}
