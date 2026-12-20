/* eslint-disable complexity -- offline ASN/geo/leak classification is a branch-per-fact mapper */
// Exit-IP and network quality facts for `graft space doctor` and `graft proxy check`.
//
// Only free public endpoints that need no account are used (Cloudflare's trace page and
// ipwho.is), and every fact is optional: an unreachable or non-JSON source becomes an explicit
// unknown/unsupported field instead of a paid lookup or an invented answer. ASN quality is
// classified offline from the ASN number/organisation text against built-in hosting/VPN/residential
// tables. WebRTC and DNS leak status are unknown unless a browser probe or caller supplies those
// facts; no third-party leak-test service is contacted.

export type AsnKind = "residential" | "datacenter" | "vpn" | "unknown";

export interface AsnClassification {
  kind: AsnKind;
  reason: string;
}

export interface LeakStatus {
  status: "ok" | "leak" | "unknown";
  detail: string;
  addresses?: string[];
}

export type MatchState = boolean | "unknown";

export interface ExitNetworkFacts {
  exitIp?: string;
  country?: string;
  city?: string;
  region?: string;
  asn?: string;
  asnOrg?: string;
  timezone?: string;
  locale?: string;
  webrtcCandidates?: Array<{ type?: string; address?: string }>;
  dnsLeak?: boolean | "unknown";
  sources?: string[];
  unsupported?: string[];
  errors?: string[];
}

export interface NetworkProbe {
  fetchText(url: string): Promise<string | undefined>;
  fetchJson(url: string): Promise<unknown>;
}

export const DEFAULT_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
export const DEFAULT_GEO_URL = "https://ipwho.is/";

export interface InspectOptions {
  traceUrl?: string;
  geoUrl?: string;
  probe?: NetworkProbe;
  /** Facts supplied by a browser probe or explicit flags; override shell readings. */
  facts?: ExitNetworkFacts;
  /** Skip shell HTTP probes (used when facts came through the Space's own browser). */
  skipFetch?: boolean;
  timeoutMs?: number;
}

export interface NetworkDoctorReport {
  exitIp: string | null;
  country: string | null;
  city: string | null;
  region: string | null;
  asn: string | null;
  asnOrg: string | null;
  asnKind: AsnKind;
  asnQuality: AsnClassification;
  timezone: { value: string | null; match: MatchState; expectedCountry: string | null };
  locale: { value: string | null; match: MatchState };
  webrtc: LeakStatus;
  dns: LeakStatus;
  sources: string[];
  unsupported: string[];
  errors: string[];
}

const HOSTING_ORGS: readonly [string, RegExp][] = [
  ["Amazon", /\b(amazon|aws|amazon technologies)\b/i],
  ["Google", /\b(google|google cloud)\b/i],
  ["Microsoft", /\b(microsoft|azure)\b/i],
  ["DigitalOcean", /\b(digitalocean|digital ocean)\b/i],
  ["Hetzner", /\bhetzner\b/i],
  ["OVH", /\bovh\b/i],
  ["Linode/Akamai", /\b(linode|akamai connected cloud)\b/i],
  ["Vultr", /\bvultr\b/i],
  ["Oracle", /\boracle\b/i],
  ["Cloudflare", /\bcloudflare\b/i],
  ["Contabo", /\bcontabo\b/i],
  ["Scaleway", /\bscaleway\b/i],
  ["Alibaba", /\b(alibaba|aliyun)\b/i],
  ["Tencent", /\btencent\b/i],
  ["Fly.io", /\bfly\.io\b/i],
  ["Render", /\brender\b/i],
  ["M247", /\bm247\b/i],
  ["Datacamp", /\b(datacamp|leaseweb)\b/i],
];

const VPN_ORGS: readonly [string, RegExp][] = [
  ["NordVPN", /\bnordvpn\b/i],
  ["ExpressVPN", /\bexpressvpn\b/i],
  ["Surfshark", /\bsurfshark\b/i],
  ["ProtonVPN", /\bproton\s*vpn\b/i],
  ["Mullvad", /\bmullvad\b/i],
  ["PIA", /\bprivate internet access\b/i],
  ["CyberGhost", /\bcyberghost\b/i],
  ["Windscribe", /\bwindscribe\b/i],
  ["TunnelBear", /\btunnelbear\b/i],
  ["VPN", /\b(vpn|virtual private network)\b/i],
];

const RESIDENTIAL_ORGS: readonly [string, RegExp][] = [
  ["Jio", /\b(jio|reliance jio)\b/i],
  ["Airtel", /\b(bharti airtel|airtel)\b/i],
  ["BSNL", /\bbsnl\b/i],
  ["Vodafone/Idea", /\b(vodafone|vi telecom|idea cellular)\b/i],
  ["Comcast/Xfinity", /\b(comcast|xfinity)\b/i],
  ["Verizon", /\bverizon\b/i],
  ["AT&T", /\b(at&t|att services)\b/i],
  ["Spectrum/Charter", /\b(charter|spectrum)\b/i],
  ["BT", /\b(british telecom|bt group)\b/i],
  ["Virgin Media", /\bvirgin media\b/i],
  ["Deutsche Telekom", /\b(deutsche telekom|telekom)\b/i],
  ["Orange", /\borange\b/i],
  [
    "Broadband/ISP",
    /\b(broadband|telecom|telco|internet service|isp|cable|wireless|cellular|mobile network)\b/i,
  ],
];

const HOSTING_ASNS = new Set([
  "AS14061", // DigitalOcean
  "AS24940", // Hetzner
  "AS16276", // OVH
  "AS16509", // Amazon
  "AS14618", // Amazon
  "AS15169", // Google
  "AS8075", // Microsoft
  "AS63949", // Linode/Akamai
  "AS20473", // Vultr
  "AS13335", // Cloudflare
  "AS31898", // Oracle
  "AS51167", // Contabo
  "AS9009", // M247
  "AS60068", // Datacamp
  "AS212238", // Datacamp
]);

const VPN_ASNS = new Set([
  "AS9009", // M247 (hosting/VPN)
  "AS212238", // Datacamp
]);

const RESIDENTIAL_ASNS = new Set([
  "AS55836", // Reliance Jio
  "AS45609", // Bharti Airtel
  "AS9829", // BSNL
  "AS7922", // Comcast
  "AS701", // Verizon
  "AS7018", // AT&T
  "AS20115", // Charter/Spectrum
]);

export function normalizeAsn(value: string | undefined): string | undefined {
  const raw = String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/^AS\s*/, "");
  if (!/^\d{1,10}$/.test(raw)) return undefined;
  return `AS${raw}`;
}

/** Offline ASN quality classification from an ASN number and/or organisation text. */
export function classifyAsn(asn?: string, org?: string): AsnClassification {
  const normalized = normalizeAsn(asn);
  const label = String(org ?? "").trim();
  for (const [name, pattern] of VPN_ORGS)
    if (label && pattern.test(label))
      return { kind: "vpn", reason: `organisation matches ${name}` };
  if (normalized && VPN_ASNS.has(normalized))
    return { kind: "vpn", reason: `known VPN/hosting ASN ${normalized}` };
  for (const [name, pattern] of HOSTING_ORGS)
    if (label && pattern.test(label))
      return { kind: "datacenter", reason: `organisation matches ${name}` };
  if (normalized && HOSTING_ASNS.has(normalized))
    return { kind: "datacenter", reason: `known hosting ASN ${normalized}` };
  for (const [name, pattern] of RESIDENTIAL_ORGS)
    if (label && pattern.test(label))
      return { kind: "residential", reason: `organisation matches ${name}` };
  if (normalized && RESIDENTIAL_ASNS.has(normalized))
    return { kind: "residential", reason: `known ISP ASN ${normalized}` };
  return {
    kind: "unknown",
    reason:
      normalized || label ? "ASN is not in the offline hosting/VPN/ISP tables" : "no ASN data",
  };
}

const ZONE_COUNTRY: Record<string, string> = {
  "Asia/Kolkata": "IN",
  "Asia/Calcutta": "IN",
  "Asia/Mumbai": "IN",
  "Asia/Delhi": "IN",
  "Asia/Dubai": "AE",
  "Asia/Singapore": "SG",
  "Asia/Hong_Kong": "HK",
  "Asia/Tokyo": "JP",
  "Asia/Seoul": "KR",
  "Asia/Shanghai": "CN",
  "Asia/Bangkok": "TH",
  "Asia/Jakarta": "ID",
  "Asia/Manila": "PH",
  "Asia/Karachi": "PK",
  "Asia/Dhaka": "BD",
  "Asia/Colombo": "LK",
  "Asia/Kathmandu": "NP",
  "Europe/London": "GB",
  "Europe/Dublin": "IE",
  "Europe/Paris": "FR",
  "Europe/Berlin": "DE",
  "Europe/Madrid": "ES",
  "Europe/Rome": "IT",
  "Europe/Amsterdam": "NL",
  "Europe/Brussels": "BE",
  "Europe/Zurich": "CH",
  "Europe/Vienna": "AT",
  "Europe/Stockholm": "SE",
  "Europe/Oslo": "NO",
  "Europe/Copenhagen": "DK",
  "Europe/Helsinki": "FI",
  "Europe/Warsaw": "PL",
  "Europe/Prague": "CZ",
  "Europe/Lisbon": "PT",
  "Europe/Athens": "GR",
  "Europe/Istanbul": "TR",
  "Europe/Kyiv": "UA",
  "Europe/Moscow": "RU",
  "America/New_York": "US",
  "America/Chicago": "US",
  "America/Denver": "US",
  "America/Phoenix": "US",
  "America/Los_Angeles": "US",
  "America/Anchorage": "US",
  "Pacific/Honolulu": "US",
  "America/Toronto": "CA",
  "America/Vancouver": "CA",
  "America/Mexico_City": "MX",
  "America/Sao_Paulo": "BR",
  "America/Buenos_Aires": "AR",
  "America/Santiago": "CL",
  "America/Bogota": "CO",
  "Africa/Johannesburg": "ZA",
  "Africa/Lagos": "NG",
  "Africa/Nairobi": "KE",
  "Africa/Cairo": "EG",
  "Australia/Sydney": "AU",
  "Australia/Melbourne": "AU",
  "Australia/Perth": "AU",
  "Pacific/Auckland": "NZ",
};

export function countryForTimeZone(timeZone: string | undefined): string | undefined {
  if (!timeZone) return undefined;
  if (ZONE_COUNTRY[timeZone]) return ZONE_COUNTRY[timeZone];
  const zone = timeZone.trim();
  if (zone.startsWith("US/")) return "US";
  if (zone.startsWith("Canada/")) return "CA";
  if (zone.startsWith("Brazil/")) return "BR";
  if (zone.startsWith("Australia/")) return "AU";
  return undefined;
}

export function countryForLocale(locale: string | undefined): string | undefined {
  const text = String(locale ?? "")
    .trim()
    .replace(/_/g, "-");
  const match = /^[A-Za-z]{2,3}-(?:[A-Za-z]{4}-)?([A-Za-z]{2})$/.exec(text);
  return match?.[1]?.toUpperCase();
}

export function matchTimezone(
  timeZone: string | undefined,
  country: string | undefined,
): { match: MatchState; expectedCountry: string | null } {
  const zoneCountry = countryForTimeZone(timeZone);
  if (!timeZone || !country || !zoneCountry)
    return { match: "unknown", expectedCountry: zoneCountry ?? null };
  return {
    match: zoneCountry.toUpperCase() === country.toUpperCase(),
    expectedCountry: zoneCountry,
  };
}

export function matchLocale(locale: string | undefined, country: string | undefined): MatchState {
  const region = countryForLocale(locale);
  if (!region || !country) return "unknown";
  return region === country.toUpperCase();
}

function normalizeAddress(value: string | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
}

/** WebRTC leak status from gathered ICE candidates compared with the exit IP. */
export function webrtcLeakStatus(
  candidates: Array<{ type?: string; address?: string }> | undefined,
  exitIp: string | undefined,
): LeakStatus {
  if (!candidates) return { status: "unknown", detail: "no browser WebRTC probe ran" };
  const addresses = candidates
    .map((candidate) => String(candidate.address ?? "").trim())
    .filter((address) => address && !/\.local$/i.test(address));
  if (addresses.length === 0)
    return { status: "ok", detail: "WebRTC gathered no IP addresses (mDNS candidates only)" };
  const target = normalizeAddress(exitIp);
  const leaked = target
    ? addresses.filter((address) => normalizeAddress(address) !== target)
    : addresses;
  if (!target)
    return {
      status: "unknown",
      detail: "WebRTC gathered addresses but the exit IP is unknown",
      addresses,
    };
  if (leaked.length)
    return {
      status: "leak",
      detail: `WebRTC exposes addresses that are not the exit IP: ${leaked.join(", ")}`,
      addresses: leaked,
    };
  return { status: "ok", detail: `WebRTC candidates match the exit IP ${target}` };
}

export function dnsLeakStatus(fact: boolean | "unknown" | undefined): LeakStatus {
  if (fact === true) return { status: "leak", detail: "DNS resolver differs from the proxy route" };
  if (fact === false) return { status: "ok", detail: "DNS resolver matches the proxy route" };
  return {
    status: "unknown",
    detail: "DNS resolver leak status was not measured (no browser DNS resolver data)",
  };
}

export function parseTrace(text: string | undefined): {
  ip?: string;
  country?: string;
  colo?: string;
} {
  const out: { ip?: string; country?: string; colo?: string } = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key === "ip" && value) out.ip = value;
    else if (key === "loc" && value) out.country = value.toUpperCase();
    else if (key === "colo" && value) out.colo = value;
  }
  return out;
}

interface GeoFields {
  ip?: string;
  country?: string;
  city?: string;
  region?: string;
  timezone?: string;
  asn?: string;
  asnOrg?: string;
}

function stringAt(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function parseGeoJson(raw: unknown): GeoFields {
  if (!raw || typeof raw !== "object") return {};
  const row = raw as Record<string, unknown>;
  if (row.success === false) return {};
  const connection =
    row.connection && typeof row.connection === "object"
      ? (row.connection as Record<string, unknown>)
      : {};
  const timezone =
    row.timezone && typeof row.timezone === "object"
      ? (row.timezone as Record<string, unknown>)
      : {};
  const ip = stringAt(row.ip);
  const country = (stringAt(row.country_code) ?? stringAt(row.country))?.toUpperCase();
  const city = stringAt(row.city);
  const region = stringAt(row.region);
  const tz = stringAt(timezone.id) ?? stringAt(row.timezone);
  const asn = stringAt(connection.asn) ?? stringAt(row.asn);
  const asnOrg =
    stringAt(connection.org) ?? stringAt(connection.isp) ?? stringAt(connection.domain);
  return {
    ...(ip ? { ip } : {}),
    ...(country ? { country } : {}),
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(tz ? { timezone: tz } : {}),
    ...(asn ? { asn } : {}),
    ...(asnOrg ? { asnOrg } : {}),
  };
}

function defaultProbe(timeoutMs: number): NetworkProbe {
  const fetchWithTimeout = async (url: string): Promise<Response | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: { accept: "text/plain, application/json" },
      });
      return response.ok ? response : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    fetchText: async (url) => {
      const response = await fetchWithTimeout(url);
      return response ? response.text().catch(() => undefined) : undefined;
    },
    fetchJson: async (url) => {
      const response = await fetchWithTimeout(url);
      return response ? response.json().catch(() => undefined) : undefined;
    },
  };
}

export async function inspectExitNetwork(
  options: InspectOptions = {},
): Promise<NetworkDoctorReport> {
  const traceUrl = options.traceUrl ?? DEFAULT_TRACE_URL;
  const geoUrl = options.geoUrl ?? DEFAULT_GEO_URL;
  const probe = options.probe ?? defaultProbe(options.timeoutMs ?? 5_000);
  const sources = new Set<string>(options.facts?.sources ?? []);
  const unsupported = new Set<string>(options.facts?.unsupported ?? []);
  const errors: string[] = [...(options.facts?.errors ?? [])];
  const supply = options.facts;

  let trace: { ip?: string; country?: string; colo?: string } = {};
  let geo: GeoFields = {};
  if (!options.skipFetch && (supply?.exitIp === undefined || supply?.country === undefined)) {
    try {
      const text = await probe.fetchText(traceUrl);
      if (text) {
        trace = parseTrace(text);
        sources.add("cloudflare-trace");
      } else errors.push("trace source returned no data");
    } catch (error) {
      errors.push(`trace source failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (
    !options.skipFetch &&
    (supply?.city === undefined ||
      supply?.asn === undefined ||
      supply?.asnOrg === undefined ||
      supply?.timezone === undefined ||
      supply?.country === undefined)
  ) {
    try {
      const raw = await probe.fetchJson(geoUrl);
      if (raw) {
        geo = parseGeoJson(raw);
        if (Object.keys(geo).length) sources.add("ipwho.is");
        else errors.push("geo source returned an unusable answer");
      } else errors.push("geo source returned no data");
    } catch (error) {
      errors.push(`geo source failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const exitIp = supply?.exitIp ?? trace.ip ?? geo.ip;
  const country = (supply?.country ?? trace.country ?? geo.country)?.toUpperCase();
  const city = supply?.city ?? geo.city;
  const region = supply?.region ?? geo.region;
  const asn = supply?.asn ?? geo.asn;
  const asnOrg = supply?.asnOrg ?? geo.asnOrg;
  const timezone = supply?.timezone ?? geo.timezone;
  const locale = supply?.locale;
  if (asn === undefined) unsupported.add("ASN data unavailable from public sources");
  if (city === undefined) unsupported.add("city unavailable from public sources");
  const asnQuality = classifyAsn(asn, asnOrg);
  const timezoneMatch = matchTimezone(timezone, country);
  const webrtc = webrtcLeakStatus(supply?.webrtcCandidates, exitIp);
  const dns = dnsLeakStatus(supply?.dnsLeak);
  if (!supply?.webrtcCandidates) unsupported.add("WebRTC leak status unknown (no browser probe)");
  if (supply?.dnsLeak === undefined) unsupported.add("DNS leak status unknown (not measured)");

  return {
    exitIp: exitIp ?? null,
    country: country ?? null,
    city: city ?? null,
    region: region ?? null,
    asn: asn ?? null,
    asnOrg: asnOrg ?? null,
    asnKind: asnQuality.kind,
    asnQuality,
    timezone: {
      value: timezone ?? null,
      match: timezoneMatch.match,
      expectedCountry: timezoneMatch.expectedCountry,
    },
    locale: {
      value: locale ?? null,
      match: matchLocale(locale, country),
    },
    webrtc,
    dns,
    sources: [...sources],
    unsupported: [...unsupported],
    errors,
  };
}

export function formatNetworkDoctorReport(report: NetworkDoctorReport, title: string): string {
  const matchText = (value: MatchState): string =>
    value === true ? "match" : value === false ? "mismatch" : "unknown";
  const lines = [
    `${title}`,
    `  exit IP:     ${report.exitIp ?? "unknown"}`,
    `  location:    ${[report.city, report.region, report.country].filter(Boolean).join(", ") || "unknown"}`,
    `  ASN:         ${report.asn ?? "unknown"}${report.asnOrg ? ` (${report.asnOrg})` : ""} -> ${report.asnKind}${report.asnKind === "unknown" ? "" : ` (${report.asnQuality.reason})`}`,
    `  timezone:    ${report.timezone.value ?? "unknown"} (${matchText(report.timezone.match)}${report.timezone.expectedCountry ? `, exit country ${report.country ?? "?"} vs zone ${report.timezone.expectedCountry}` : ""})`,
    `  locale:      ${report.locale.value ?? "unknown"} (${matchText(report.locale.match)})`,
    `  WebRTC:      ${report.webrtc.status} - ${report.webrtc.detail}`,
    `  DNS leak:    ${report.dns.status} - ${report.dns.detail}`,
  ];
  if (report.errors.length) lines.push(`  notes:       ${report.errors.join("; ")}`);
  if (report.sources.length) lines.push(`  sources:     ${report.sources.join(", ")}`);
  return lines.join("\n");
}
