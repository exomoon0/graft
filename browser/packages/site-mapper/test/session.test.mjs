import assert from "node:assert/strict";
import test from "node:test";
import {
  RunCookieJar,
  cookieHeader,
  parseSetCookie,
  storeSetCookies,
} from "../dist/runtime/session.js";

const session = (cookies) => ({ site: "example.com", savedAt: "", cookies });
const cookie = (domain, extra = {}) => ({ name: "sid", value: "1", domain, path: "/", ...extra });

test("host-only cookie matches only its exact host", () => {
  const s = session([cookie("example.com")]);
  assert.equal(cookieHeader(s, "https://example.com/x"), "sid=1");
  assert.equal(cookieHeader(s, "https://sub.example.com/x"), "");
});

test("an explicit hostOnly flag wins even with a leading dot", () => {
  const s = session([cookie(".example.com", { hostOnly: true })]);
  assert.equal(cookieHeader(s, "https://example.com/x"), "sid=1");
  assert.equal(cookieHeader(s, "https://www.example.com/x"), "");
});

test("a dot-domain cookie matches the host and its subdomains", () => {
  const s = session([cookie(".example.com")]);
  assert.equal(cookieHeader(s, "https://example.com/x"), "sid=1");
  assert.equal(cookieHeader(s, "https://deep.sub.example.com/x"), "sid=1");
});

test("path matching is RFC 6265: /foo does not cover /foobar", () => {
  const s = session([cookie("example.com", { path: "/foo" })]);
  assert.equal(cookieHeader(s, "https://example.com/foo"), "sid=1");
  assert.equal(cookieHeader(s, "https://example.com/foo/bar"), "sid=1");
  assert.equal(cookieHeader(s, "https://example.com/foobar"), "");
  const tail = session([cookie("example.com", { path: "/foo/" })]);
  assert.equal(cookieHeader(tail, "https://example.com/foo/bar"), "sid=1");
  assert.equal(cookieHeader(tail, "https://example.com/foo"), "");
});

test("a stored Domain cookie covers subdomains; a foreign Domain is refused", () => {
  const s = session([]);
  storeSetCookies(s, "https://www.example.com/login", [
    "sid=9; Domain=.example.com; Path=/",
    "bad=1; Domain=other.test; Path=/",
    "evil=1; Domain=ample.com; Path=/",
  ]);
  assert.equal(s.cookies.length, 1, "only the domain-matching cookie is stored");
  assert.equal(cookieHeader(s, "https://api.example.com/x"), "sid=9");
  assert.equal(cookieHeader(s, "https://example.com/x"), "sid=9");
  assert.equal(cookieHeader(s, "https://notexample.com/x"), "");
});

test("no Domain attribute means host-only and the RFC default path", () => {
  const s = session([]);
  storeSetCookies(s, "https://example.com/app/login/page", ["sid=1"]);
  assert.equal(s.cookies[0].hostOnly, true);
  assert.equal(s.cookies[0].path, "/app/login");
  assert.equal(cookieHeader(s, "https://example.com/app/login/other"), "sid=1");
  assert.equal(cookieHeader(s, "https://sub.example.com/app/login/other"), "");
  assert.equal(cookieHeader(s, "https://example.com/app/other"), "");
});

test("Max-Age wins over Expires, in either order; a non-/ Path falls back to the default", () => {
  const s = session([]);
  storeSetCookies(s, "https://example.com/a/b", [
    "a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=3600; Path=relative",
    "b=2; Max-Age=3600; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
  ]);
  assert.equal(cookieHeader(s, "https://example.com/a/c"), "a=1; b=2");
  assert.equal(cookieHeader(s, "https://example.com/elsewhere"), "b=2");
});

test("an expired Set-Cookie deletes the stored cookie instead of being kept", () => {
  const s = session([cookie("example.com")]);
  storeSetCookies(s, "https://example.com/", ["sid=gone; Max-Age=0; Path=/"]);
  assert.equal(s.cookies.length, 0);
  storeSetCookies(s, "https://example.com/", [cookie("example.com").name + "=2; Path=/"]);
  storeSetCookies(s, "https://example.com/", [
    "sid=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]);
  assert.equal(s.cookies.length, 0);
});

test("expiry is an edge: a cookie expiring now is not sent, one second later is", () => {
  const now = 1_800_000_000;
  const at = session([cookie("example.com", { expires: now })]);
  assert.equal(cookieHeader(at, "https://example.com/", now), "");
  const later = session([cookie("example.com", { expires: now + 1 })]);
  assert.equal(cookieHeader(later, "https://example.com/", now), "sid=1");
});

test("__Host- and __Secure- prefix rules are enforced at store time", () => {
  const s = session([]);
  storeSetCookies(s, "https://example.com/", [
    "__Host-a=1; Path=/",
    "__Secure-b=1; Path=/",
    "__Host-c=1; Secure; Path=/",
    "__Secure-d=1; Secure; Path=/",
  ]);
  assert.deepEqual(
    s.cookies.map((item) => item.name),
    ["__Host-c", "__Secure-d"],
  );
  assert.equal(parseSetCookie("x=1; Domain=other.test", "https://example.com/"), undefined);
});

test("a run-local jar isolates runs: rotations never touch the exported session", () => {
  const base = session([cookie("example.com")]);
  const jar = new RunCookieJar(base);
  jar.store("https://example.com/login", ["sid=rotated; Path=/"]);
  assert.equal(jar.header("https://example.com/x"), "sid=rotated");
  assert.equal(base.cookies[0].value, "1", "the caller's session is untouched");
  const other = new RunCookieJar(base);
  assert.equal(other.header("https://example.com/x"), "sid=1", "a second run starts clean");
  jar.useSession(session([cookie("example.com", { value: "fresh" })]));
  assert.equal(jar.header("https://example.com/x"), "sid=fresh");
});

test("a lookalike suffix never matches a domain cookie", () => {
  const s = session([cookie(".example.com"), cookie("example.com")]);
  assert.equal(cookieHeader(s, "https://evil-example.com/x"), "");
  assert.equal(cookieHeader(s, "https://notexample.com/x"), "");
  assert.equal(cookieHeader(s, "https://example.com.evil.test/x"), "");
});
