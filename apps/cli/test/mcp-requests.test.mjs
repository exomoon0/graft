// MCP visibility for the unified HumanRequest lifecycle: graft_requests lists pauses and drives
// open/takeover/handback/approve/deny/check through the selected daemon's approvals endpoint.
import assert from "node:assert/strict";
import test from "node:test";
import { GRAFT_REQUESTS_TOOL, graftRequestsCall } from "../dist/mcp-requests.js";

function fakeClient(calls) {
  return {
    async approvals(body) {
      calls.push(body);
      if (body.action === "state")
        return {
          ok: true,
          count: 1,
          entries: [
            {
              id: "w0123456789abcdef0123",
              request: { id: "w0123456789abcdef0123", kind: "auth", message: "Sign in" },
            },
          ],
        };
      return {
        ok: true,
        result: {
          ok: true,
          action: body.action,
          ...(body.id ? { id: body.id } : {}),
          released: true,
        },
      };
    },
  };
}

test("graft_requests lists the same HumanRequest ids and routes canonical actions", async () => {
  const calls = [];
  const graft = async () => fakeClient(calls);
  const listed = await graftRequestsCall({ action: "list" }, graft);
  assert.equal(listed.count, 1);
  assert.equal(listed.requests[0].id, "w0123456789abcdef0123");
  assert.deepEqual(calls[0], { action: "state" });

  for (const action of ["open", "takeover", "handback", "approve", "deny", "check"]) {
    const result = await graftRequestsCall({ action, id: "w0123456789abcdef0123" }, graft);
    assert.equal(result.action, action);
  }
  assert.deepEqual(
    calls.slice(1).map((call) => call.action),
    ["open", "takeover", "handback", "approve", "deny", "check"],
  );
  await assert.rejects(() => graftRequestsCall({ action: "takeover" }, graft), /needs \{id\}/);
  assert.equal(GRAFT_REQUESTS_TOOL.inputSchema.properties.action.enum.includes("handback"), true);
});
