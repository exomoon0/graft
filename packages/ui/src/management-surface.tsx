import type { ReactElement } from "react";
import type { ManagementSection } from "./management-types.js";
import type { ManagementSurfaceProps } from "./management-surface-props.js";
import { AbilitiesPanel } from "./management-automations.js";
import { SitesPage } from "./management-site-page.js";
import { ResourcesPanel } from "./management-resources.js";
import { CapabilitiesPanel } from "./management-capabilities.js";
import { BrowserPrivacySettings, SetupHealthSettings } from "./management-settings.js";
import { RoutinesPanel } from "./management-routines.js";
import { usePageTitle } from "./page-title.js";

export type { ManagementSurfaceProps } from "./management-surface-props.js";

/** Sections shown inside a host page that already carries the title. */
const BARE_SECTIONS = new Set<ManagementSection>(["browser", "health"]);

export function ManagementSurface(props: ManagementSurfaceProps): ReactElement {
  const titles: Record<ManagementSection, string> = {
    sites: "Sites",
    skills: "Skills",
    resources: "Pi skills & extensions",
    capabilities: "CLIs & MCP servers",
    browser: "Browser & Privacy",
    health: "Setup / Health",
    routines: "Watchers & Routines",
  };
  usePageTitle(titles[props.section], props.subsection !== true);
  const sub = props.subsection === true;
  return (
    <section
      className={sub ? "management-main management-sub" : "management-main"}
      aria-label={titles[props.section]}
    >
      {!(sub && BARE_SECTIONS.has(props.section)) && (
        <header className="management-heading">
          <div>{sub ? <h2>{titles[props.section]}</h2> : <h1>{titles[props.section]}</h1>}</div>
        </header>
      )}
      {props.error && (
        <p className="management-error" role="status">
          {props.error}
        </p>
      )}
      <SectionBody {...props} />
    </section>
  );
}

function SectionBody(props: ManagementSurfaceProps): ReactElement | null {
  if (props.section === "skills") return <AbilitiesPanel {...props} />;
  if (props.section === "sites") return <SitesPage {...props} />;
  if (props.section === "resources") return <ResourcesPanel {...props} />;
  if (props.section === "capabilities") return <CapabilitiesPanel {...props} />;
  if (props.section === "browser") return <BrowserPrivacySettings {...props} />;
  if (props.section === "health") return <SetupHealthSettings {...props} />;
  if (props.section === "routines") return <RoutinesPanel {...props} />;
  return null;
}
