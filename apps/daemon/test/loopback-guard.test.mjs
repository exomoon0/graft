import assert from "node:assert/strict";
import test from "node:test";
import { loopbackHosts, loopbackRefusal } from "../dist/loopback-guard.js";

const hosts = loopbackHosts(4100);
const req = (headers, method = "GET") => ({ headers, method });

test("only this machine's names and port pass the Host check", () => {
  for (const host of ["127.0.0.1:4100", "localhost:4100", "[::1]:4100", "LOCALHOST:4100"])
    assert.equal(loopbackRefusal(req({ host }), hosts), undefined);
  for (const host of ["evil.com:4100", "127.0.0.1:9999", "", "127.0.0.1.nip.io:4100"])
    assert.equal(loopbackRefusal(req({ host }), hosts)?.status, 421);
});

test("cross-site browser requests are refused unless they come from the extension", () => {
  const host = "127.0.0.1:4100";
  assert.equal(
    loopbackRefusal(
      req({ host, "sec-fetch-site": "cross-site", origin: "https://evil.com" }),
      hosts,
    )?.status,
    403,
  );
  assert.equal(
    loopbackRefusal(
      req({ host, "sec-fetch-site": "cross-site", origin: "chrome-extension://abc" }),
      hosts,
    ),
    undefined,
  );
  assert.equal(loopbackRefusal(req({ host, "sec-fetch-site": "same-origin" }), hosts), undefined);
});

test("a read-only static server may serve a cross-site top-level GET navigation", () => {
  const host = "127.0.0.1:4100";
  const navigate = { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
  // The programmatic-open case: navigation mode, GET, opt-in server.
  assert.equal(
    loopbackRefusal(req(navigate), hosts, { allowCrossSiteNavigation: true }),
    undefined,
  );
  // Without the opt-in the same navigation is refused: API and state-changing routes never opt in.
  assert.equal(loopbackRefusal(req(navigate), hosts)?.status, 403);
  assert.equal(
    loopbackRefusal(req(navigate), hosts, { allowCrossSiteNavigation: false })?.status,
    403,
  );
});

test("the navigation allowance never covers mutations, fetch modes or foreign hosts", () => {
  const host = "127.0.0.1:4100";
  const optIn = { allowCrossSiteNavigation: true };
  const cross = { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
  // Non-GET navigations (a form post is a mutation, not a page load) stay refused.
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"])
    assert.equal(loopbackRefusal(req(cross, method), hosts, optIn)?.status, 403, method);
  assert.equal(
    loopbackRefusal(req({ ...cross, "content-type": "application/json" }, "POST"), hosts, optIn)
      ?.status,
    403,
    "even a JSON mutation",
  );
  // Fetch/XHR loads and header-less cross-site requests stay refused.
  for (const mode of ["cors", "no-cors", "same-origin", "websocket"])
    assert.equal(
      loopbackRefusal(req({ ...cross, "sec-fetch-mode": mode }), hosts, optIn)?.status,
      403,
      mode,
    );
  assert.equal(
    loopbackRefusal(req({ host, "sec-fetch-site": "cross-site" }), hosts, optIn)?.status,
    403,
    "no Fetch Metadata mode",
  );
  // A foreign Host is refused before the navigation allowance is ever considered.
  assert.equal(
    loopbackRefusal(
      req({
        host: "evil.example:4100",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
      }),
      hosts,
      optIn,
    )?.status,
    421,
  );
  // Same-site and extension navigations keep their existing paths.
  assert.equal(
    loopbackRefusal(
      req({ host, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }),
      hosts,
    ),
    undefined,
  );
});

test("the navigation allowance requires a document destination when one is sent", () => {
  const host = "127.0.0.1:4100";
  const optIn = { allowCrossSiteNavigation: true };
  const base = { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
  // A real top-level navigation (terminal/chat link click, programmatic open).
  assert.equal(
    loopbackRefusal(req({ ...base, "sec-fetch-dest": "document" }), hosts, optIn),
    undefined,
  );
  // Subresource destinations dressed as navigations stay refused.
  for (const dest of ["script", "style", "empty", "iframe", "image"])
    assert.equal(
      loopbackRefusal(req({ ...base, "sec-fetch-dest": dest }), hosts, optIn)?.status,
      403,
      dest,
    );
  // No destination header (older clients): the mode-only reading still applies.
  assert.equal(loopbackRefusal(req(base), hosts, optIn), undefined);
});

test("mutating requests must be JSON; form posts are refused", () => {
  const host = "127.0.0.1:4100";
  for (const type of [
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
  ])
    assert.equal(loopbackRefusal(req({ host, "content-type": type }, "POST"), hosts)?.status, 415);
  assert.equal(
    loopbackRefusal(
      req({ host, "content-type": "application/json; charset=utf-8" }, "POST"),
      hosts,
    ),
    undefined,
  );
  assert.equal(loopbackRefusal(req({ host }, "POST"), hosts), undefined);
  assert.equal(
    loopbackRefusal(req({ host, "content-type": "text/plain" }, "GET"), hosts),
    undefined,
  );
});
