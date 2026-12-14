// Manage is five things: Providers & API Keys (the models Graft thinks with), Browser &
// Privacy (tab placement, the pill and cursor, permissions, My Details), Sites (what Graft
// can do per site, its readable skill text, and the account it uses), Watchers & Routines
// (scheduled checks and watchers: what runs unattended and when it last ran), and Setup /
// Health (setup readiness, the helper, and developer internals). Chats and Activity stay
// reachable from ⌘K.

export type ManageView =
  "providers" | "browser" | "sites" | "routines" | "health" | "chats" | "activity";

export interface ManageNavItem {
  view: Exclude<ManageView, "chats" | "activity">;
  label: string;
  /** A divider sits above this item. */
  divided?: boolean;
}

export const MANAGE_NAV: readonly ManageNavItem[] = [
  { view: "providers", label: "Providers & API Keys" },
  { view: "browser", label: "Browser & Privacy" },
  { view: "sites", label: "Sites" },
  { view: "routines", label: "Watchers & Routines" },
  { view: "health", label: "Setup / Health" },
];

/** `?view=` or `#page` to a page. Old page names (settings, forms, advanced, routines…) still land. */
const ROUTES: Record<string, ManageView> = {
  providers: "providers",
  models: "providers",
  signin: "providers",
  browser: "browser",
  privacy: "browser",
  settings: "browser",
  details: "browser",
  autofill: "browser",
  forms: "browser",
  sites: "sites",
  sessions: "sites",
  blocked: "sites",
  skills: "sites",
  abilities: "sites",
  // The Learn page is gone; old #learn links land on Sites.
  learn: "sites",
  // Automations (routines/watchers) is a Manage page again; its old links land there.
  automations: "routines",
  watches: "routines",
  watchers: "routines",
  routines: "routines",
  schedules: "routines",
  snipers: "routines",
  webhooks: "routines",
  health: "health",
  setup: "health",
  advanced: "health",
  resources: "health",
  capabilities: "health",
  chats: "chats",
  activity: "activity",
};

export function viewFromRoute(route: string | null): ManageView {
  return (route && Object.hasOwn(ROUTES, route) && ROUTES[route]) || "sites";
}
