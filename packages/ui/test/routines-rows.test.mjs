import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RoutinesPanel,
  cadenceLabel,
  nextRunLabel,
  routineHost,
} from "../dist/management-routines.js";

// Watchers in one pass: a single compact toolbar (search plus the status pills), single-line
// rows (dot · title · host · cadence · next run · switch), details only when a row expands.

const routine = (overrides = {}) => ({
  routineId: "11111111-1111-4111-8111-111111111111",
  chatId: "chat-1",
  chatTitle: "Deals",
  title: "Price drop watch",
  instruction: "Tell me if the price drops.",
  schedule: { kind: "interval", everyMinutes: 1440, timeZone: "Asia/Kolkata" },
  checks: true,
  sites: ["www.example.com"],
  nextDueAt: "2026-12-15T09:07:00.000Z",
  requiredBrowserInstanceId: null,
  enabled: true,
  revision: 2,
  recentRuns: [],
  ...overrides,
});

function panel(routines) {
  return renderToStaticMarkup(
    createElement(RoutinesPanel, {
      section: "browser",
      snapshot: { chats: [{ chatId: "chat-1", title: "Deals" }], routines },
      selectedChatId: "chat-1",
      loading: false,
      error: "",
      connectionLabel: "Connected",
      theme: "dark",
      onRefresh() {},
      onSelectChat() {},
      onOpenChat() {},
      onAction() {},
      onTheme() {},
      onSuggest() {},
    }),
  );
}

test("row segments read in one line: host, cadence and next run", () => {
  assert.equal(routineHost(routine()), "example.com", "www is stripped");
  assert.equal(routineHost(routine({ sites: [] })), "Any site", "unrestricted says so");
  assert.equal(routineHost(routine({ sites: ["https://shop.example.org/x"] })), "shop.example.org");
  assert.equal(cadenceLabel(routine().schedule), "Daily");
  assert.equal(cadenceLabel({ kind: "interval", everyMinutes: 10080, timeZone: "UTC" }), "Weekly");
  assert.equal(cadenceLabel({ kind: "interval", everyMinutes: 120, timeZone: "UTC" }), "Every 2h");
  assert.equal(cadenceLabel({ kind: "interval", everyMinutes: 45, timeZone: "UTC" }), "Every 45m");
  assert.equal(
    cadenceLabel({
      kind: "calendar",
      daysOfWeek: [1, 2, 3, 4, 5],
      localTime: "09:00",
      timeZone: "UTC",
    }),
    "Weekdays",
  );
  assert.equal(
    cadenceLabel({ kind: "once", atUtc: "2026-12-15T09:07:00.000Z", timeZone: "UTC" }),
    "Once",
  );
  assert.match(nextRunLabel(routine()), /^Next \w{3} \d{2}:\d{2}$/);
  assert.equal(nextRunLabel(routine({ enabled: false })), "Paused");
  assert.equal(nextRunLabel(routine({ nextDueAt: null })), "Not scheduled");
});

test("the panel is one toolbar: search, status pills, type and sort menus, then rows", () => {
  const html = panel([
    routine(),
    routine({
      routineId: "22222222-2222-4222-8222-222222222222",
      title: "Morning scan",
      enabled: false,
      sites: ["shop.example.org"],
      schedule: {
        kind: "calendar",
        daysOfWeek: [1, 2, 3, 4, 5],
        localTime: "09:00",
        timeZone: "UTC",
      },
    }),
  ]);
  assert.equal(html.match(/routines-toolbar/g).length, 1, "exactly one toolbar");
  assert.doesNotMatch(html, /automation-filters/, "no second stacked filter bar");
  assert.match(html, /aria-label="Search automations"/);
  assert.match(html, /aria-label="Automation status"/);
  assert.match(html, />All<\/button>/);
  assert.match(html, />Active<\/button>/);
  assert.match(html, />Paused<\/button>/);
  assert.match(html, /aria-label="Automation type"/);
  assert.match(html, /aria-label="Sort"/);
  // Rows: expandable title button (collapsed by default), dot, segments, a real switch.
  assert.match(html, /class="routine-dot"[^>]*data-enabled="true"/);
  assert.match(
    html,
    /aria-expanded="false"[^>]*aria-controls="routine-details-11111111-1111-4111-8111-111111111111"/,
  );
  assert.match(html, /class="routine-title">Price drop watch</);
  assert.match(html, /class="routine-host">example\.com</);
  assert.match(html, /class="routine-cadence">Daily</);
  assert.match(html, /class="routine-next">Next \w{3} \d{2}:\d{2}</);
  assert.match(html, /role="switch"[^>]*checked=""/);
  assert.match(html, /aria-label="Pause Price drop watch"/);
  assert.match(html, /class="routine-dot"[^>]*data-enabled="false"/);
  assert.match(html, /aria-label="Resume Morning scan"/);
  assert.match(html, /class="routine-next">Paused</);
  // Details stay out of the markup until a row is expanded.
  assert.doesNotMatch(html, /routine-details"/, "no detail block while collapsed");
  assert.doesNotMatch(html, /Tell me if the price drops\./, "instruction only in the details");
});
