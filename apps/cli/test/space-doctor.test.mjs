import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyAsn,
  countryForLocale,
  countryForTimeZone,
  dnsLeakStatus,
  inspectExitNetwork,
  matchLocale,
  matchTimezone,
  normalizeAsn,
  webrtcLeakStatus,
} from "../dist/space-doctor.js";
import { parseBrowserDoctorFacts } from "../dist/space-cmd.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("offline ASN classification covers residential, datacenter, VPN and honest unknown", () => {
  assert.equal(normalizeAsn("as14061"), "AS14061");
  assert.equal(normalizeAsn("14061"), "AS14061");
  assert.equal(classifyAsn("AS14061", "DigitalOcean, LLC").kind, "datacenter");
  assert.equal(classifyAsn("15169", "Google LLC").kind, "datacenter");
  assert.equal(classifyAsn("AS24940", "Hetzner Online GmbH").kind, "datacenter");
  assert.equal(classifyAsn("AS55836", "Reliance Jio Infocomm Limited").kind, "residential");
  assert.equal(classifyAsn("AS7922", "Comcast Cable Communications, LLC").kind, "residential");
  assert.equal(classifyAsn("AS64500", "NordVPN").kind, "vpn");
  assert.equal(classifyAsn("AS64501", "Example Cooperative").kind, "unknown");
  assert.equal(classifyAsn(undefined, undefined).kind, "unknown");
});

test("timezone and locale matching are strict and unknown when unmapped", () => {
  assert.equal(countryForTimeZone("Asia/Kolkata"), "IN");
  assert.equal(countryForTimeZone("America/New_York"), "US");
  assert.equal(countryForLocale("en_IN"), "IN");
  assert.equal(matchTimezone("Asia/Kolkata", "IN").match, true);
  assert.equal(matchTimezone("Asia/Kolkata", "US").match, false);
  assert.equal(matchTimezone("Unknown/Zone", "IN").match, "unknown");
  assert.equal(matchTimezone(undefined, "IN").match, "unknown");
  assert.equal(matchLocale("en-IN", "IN"), true);
  assert.equal(matchLocale("en-US", "IN"), false);
  assert.equal(matchLocale("en", "IN"), "unknown");
});

test("WebRTC and DNS leak status are honest about unsupported/unknown facts", () => {
  assert.equal(webrtcLeakStatus(undefined, "203.0.113.10").status, "unknown");
  assert.equal(webrtcLeakStatus([{ address: "abc.local" }], "203.0.113.10").status, "ok");
  assert.equal(webrtcLeakStatus([{ address: "203.0.113.10" }], "203.0.113.10").status, "ok");
  const leak = webrtcLeakStatus([{ address: "10.0.0.5" }], "203.0.113.10");
  assert.equal(leak.status, "leak");
  assert.deepEqual(leak.addresses, ["10.0.0.5"]);
  assert.equal(webrtcLeakStatus([{ address: "10.0.0.5" }], undefined).status, "unknown");
  assert.equal(dnsLeakStatus(false).status, "ok");
  assert.equal(dnsLeakStatus(true).status, "leak");
  assert.equal(dnsLeakStatus(undefined).status, "unknown");
});

test("inspectExitNetwork reads injected public fixtures and never needs paid APIs", async () => {
  const urls = [];
  const report = await inspectExitNetwork({
    traceUrl: "https://trace.fixture/cdn-cgi/trace",
    geoUrl: "https://geo.fixture/",
    probe: {
      async fetchText(url) {
        urls.push(url);
        return "fl=123\nip=203.0.113.10\nloc=IN\ncolo=BOM\n";
      },
      async fetchJson(url) {
        urls.push(url);
        return {
          success: true,
          ip: "203.0.113.10",
          country_code: "IN",
          city: "Mumbai",
          region: "Maharashtra",
          timezone: { id: "Asia/Kolkata" },
          connection: { asn: "AS55836", org: "Reliance Jio Infocomm Limited" },
        };
      },
    },
    facts: {
      timezone: "Asia/Kolkata",
      locale: "en-IN",
      webrtcCandidates: [{ type: "srflx", address: "203.0.113.10" }],
      dnsLeak: false,
    },
  });
  assert.deepEqual(urls, ["https://trace.fixture/cdn-cgi/trace", "https://geo.fixture/"]);
  assert.equal(report.exitIp, "203.0.113.10");
  assert.equal(report.country, "IN");
  assert.equal(report.city, "Mumbai");
  assert.equal(report.asn, "AS55836");
  assert.equal(report.asnKind, "residential");
  assert.equal(report.timezone.match, true);
  assert.equal(report.locale.match, true);
  assert.equal(report.webrtc.status, "ok");
  assert.equal(report.dns.status, "ok");
  assert.deepEqual(report.sources.sort(), ["cloudflare-trace", "ipwho.is"]);
});

test("inspectExitNetwork reports unknown/unsupported fields when sources fail", async () => {
  const report = await inspectExitNetwork({
    probe: {
      async fetchText() {
        return undefined;
      },
      async fetchJson() {
        throw new Error("network down");
      },
    },
  });
  assert.equal(report.exitIp, null);
  assert.equal(report.country, null);
  assert.equal(report.asnKind, "unknown");
  assert.equal(report.webrtc.status, "unknown");
  assert.equal(report.dns.status, "unknown");
  assert.ok(report.errors.length >= 2);
  assert.ok(report.unsupported.some((item) => /WebRTC/.test(item)));
});

test("parseBrowserDoctorFacts maps browser probe fixtures including leak candidates", () => {
  const facts = parseBrowserDoctorFacts({
    traceText: "ip=198.51.100.5\nloc=US\n",
    geoText: JSON.stringify({
      success: true,
      city: "New York",
      region: "New York",
      country_code: "US",
      timezone: { id: "America/New_York" },
      connection: { asn: "AS14061", org: "DigitalOcean, LLC" },
    }),
    webrtc: [{ type: "host", address: "10.0.0.8" }],
    timezone: "America/New_York",
    locale: "en-US",
  });
  assert.equal(facts.exitIp, "198.51.100.5");
  assert.equal(facts.country, "US");
  assert.equal(facts.city, "New York");
  assert.equal(facts.asn, "AS14061");
  assert.equal(facts.timezone, "America/New_York");
  assert.equal(facts.locale, "en-US");
  assert.deepEqual(facts.webrtcCandidates, [{ type: "host", address: "10.0.0.8" }]);
  assert.deepEqual(facts.sources, ["browser-probe"]);
});

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("graft proxy check and space doctor print structured JSON from free fixture URLs", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/trace") {
      response.setHeader("content-type", "text/plain");
      response.end("ip=198.51.100.77\nloc=DE\n");
      return;
    }
    if (request.url === "/geo") {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          success: true,
          city: "Berlin",
          region: "Berlin",
          country_code: "DE",
          timezone: { id: "Europe/Berlin" },
          connection: { asn: "AS24940", org: "Hetzner Online GmbH" },
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end("missing");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const probe = await runCli(
    [
      "proxy",
      "check",
      "--trace-url",
      `${origin}/trace`,
      "--geo-url",
      `${origin}/geo`,
      "--timezone",
      "Europe/Berlin",
      "--locale",
      "de-DE",
      "--webrtc-ip",
      "198.51.100.77",
      "--dns-leak",
      "false",
      "--no-browser",
      "--json",
    ],
    { GRAFT_DATA_DIR: join(origin, "..", "unused") },
  );
  // The data dir above is deliberately never opened by proxy check.
  assert.equal(probe.code, 0, probe.stderr);
  const report = JSON.parse(probe.stdout);
  assert.equal(report.exitIp, "198.51.100.77");
  assert.equal(report.country, "DE");
  assert.equal(report.city, "Berlin");
  assert.equal(report.asnKind, "datacenter");
  assert.equal(report.timezone.match, true);
  assert.equal(report.locale.match, true);
  assert.equal(report.webrtc.status, "ok");
  assert.equal(report.dns.status, "ok");
  assert.match(probe.stderr, /^$/);
});
