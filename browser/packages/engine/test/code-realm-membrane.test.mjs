// The host-object membrane (Tier 1 #6): denylisted host names are unreachable in a
// realm, and handing a cell a host platform object must not let it mutate the host
// process's shared intrinsics or walk a constructor chain back to `process`.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserRealmServer } from "../dist/code-realm-server.js";
import { HOST_DENYLIST, findHostLeaks } from "../dist/code-realm-membrane.js";

function realm() {
  const server = new BrowserRealmServer();
  const waits = new Map();
  const socket = {
    readyState: 1,
    send(text) {
      const frame = JSON.parse(text);
      setImmediate(() => {
        if (frame.kind === "browser.realm.op.reply") return waits.get(frame.opId)?.(frame);
        server.handle(
          { kind: "browser.realm.event.reply", eventId: frame.eventId, value: { ok: true } },
          socket,
        );
      });
    },
  };
  let sequence = 0;
  const cell = (code) =>
    new Promise((resolve) => {
      const opId = String(++sequence);
      waits.set(opId, (frame) => resolve(frame.value));
      server.handle(
        {
          kind: "browser.realm.op",
          opId,
          op: { kind: "cell", cellId: `mb${sequence}`, chatId: "membrane", code },
        },
        socket,
      );
    });
  return { server, cell };
}

test("the denylist audit names host leaks and clears a clean scope", () => {
  assert.deepEqual(findHostLeaks({ process: {}, URL }), ["process"]);
  assert.deepEqual(findHostLeaks({ process: undefined, URL }), []);
  assert.ok(HOST_DENYLIST.includes("child_process"));
  assert.ok(HOST_DENYLIST.includes("vm"));
});

test("denylisted host names are unreachable and fetch is only the realm shim", async () => {
  const { server, cell } = realm();
  try {
    const names = [...HOST_DENYLIST, "fetch"];
    const answer = await cell(
      `[${names.map((name) => `typeof globalThis[${JSON.stringify(name)}]`).join(", ")}]`,
    );
    const types = Object.fromEntries(names.map((name, index) => [name, answer.value[index]]));
    for (const name of HOST_DENYLIST) assert.equal(types[name], "undefined", name);
    // The realm's own fetch shim exists, but it is a realm function: no constructor
    // chain off it builds host code.
    assert.equal(types.fetch, "function");
    const fetched = await cell(
      `(() => { try { return String(fetch.constructor("return typeof process")()); } catch { return "blocked"; } })()`,
    );
    assert.equal(fetched.value, "blocked");
  } finally {
    await server.close();
  }
});

test("a cell cannot mutate the host platform objects it was handed", async () => {
  const { server, cell } = realm();
  try {
    const written = await cell(
      `(() => {
         const attempts = [];
         try { URL.prototype.__graftProbe = 1; } catch {}
         attempts.push(new URL("https://x.test").__graftProbe ?? "absent");
         try { TextEncoder.prototype.__graftProbe = 1; } catch {}
         attempts.push(new TextEncoder().__graftProbe ?? "absent");
         try { crypto.subtle.__graftProbe = 1; } catch {}
         attempts.push(crypto.subtle.__graftProbe ?? "absent");
         try { const before = performance.now; performance.now = () => 0; attempts.push(performance.now === before ? "kept" : "replaced"); } catch { attempts.push("kept"); }
         return attempts;
       })()`,
    );
    assert.deepEqual(written.value, ["absent", "absent", "absent", "kept"]);
    // Host side: the same prototypes in this process were never touched.
    assert.equal(URL.prototype.__graftProbe, undefined);
    assert.equal(TextEncoder.prototype.__graftProbe, undefined);
  } finally {
    await server.close();
  }
});

test("constructor chains off instances and host-thrown errors stay blocked", async () => {
  const { server, cell } = realm();
  try {
    const probes = [
      `new URL("https://x.test").constructor.constructor("return typeof process")()`,
      `new TextEncoder().encode.constructor("return typeof process")()`,
      `new Blob(["x"]).arrayBuffer.constructor("return typeof process")()`,
      `crypto.getRandomValues.constructor("return typeof process")()`,
      `(() => { try { new Headers().get(); } catch (e) { return e.constructor.constructor("return typeof process")(); } })()`,
      `setTimeout.constructor("return typeof process")()`,
      `Object.getPrototypeOf(globalThis).constructor("return typeof process")()`,
    ];
    const safe = (expression) =>
      `(() => { try { const seen = (${expression}); return seen === undefined ? "safe" : String(seen); } catch { return "safe"; } })()`;
    const answer = await cell(`[${probes.map(safe).join(",\n")}]`);
    assert.deepEqual(
      answer.value,
      probes.map(() => "safe"),
    );
  } finally {
    await server.close();
  }
});
