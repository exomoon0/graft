// Manage is four things: Providers & API Keys (the models Graft thinks with), Browser &
// Privacy (tab placement, the pill and cursor, permissions, My Details), Sites (what Graft
// can do per site, its readable skill text, and the account it uses), and Setup / Health
// (setup readiness, the helper, and developer internals). Scheduling lives with agents, not
// here: Automations (routines/watchers) has no Manage page any more, so its old links land
// on Sites. Chats and Activity stay reachable from ⌘K.

export type ManageView = "providers" | "browser" | "sites" | "health" | "chats" | "activity";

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
  // Automations is gone as a Manage surface; watches were per-site, so old links land on Sites.
  automations: "sites",
  watches: "sites",
  watchers: "sites",
  routines: "sites",
  schedules: "sites",
  snipers: "sites",
  webhooks: "sites",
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
