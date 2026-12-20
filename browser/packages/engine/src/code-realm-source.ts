// The browser_code runtime source, in the order a realm evaluates it. Every part is JavaScript
// kept in a template string; code-realm.ts evaluates the joined list once per realm.
import { browserCodeApi } from "./code-api.js";
import { browserParkApi } from "./code-api-park.js";
import { browserFastApi } from "./code-api-page.js";
import { browserCapabilityApi, browserDocumentApi } from "./code-api-hooks.js";
import { browserPlaywrightApi } from "./code-api-playwright.js";
import { browserDataApi } from "./code-api-data.js";
import { browserListApi } from "./code-api-list.js";
import { browserReadApi } from "./code-api-read.js";
import { browserGlanceApi } from "./code-api-glance.js";
import { browserTargetApi } from "./code-api-target.js";
import { browserScrollersApi } from "./code-api-scrollers.js";
import { browserEventsApi } from "./code-api-events.js";
import { browserDemonstrationApi } from "./code-api-demonstration.js";
import { browserRecordingApi } from "./code-api-recording.js";
import { browserSitesApi } from "./code-api-sites.js";
import { browserContextApi } from "./code-api-context.js";
import { browserRecallApi } from "./code-api-recall.js";
import { browserSnipeApi } from "./code-api-snipe.js";
import { browserChangesApi } from "./code-api-changes-store.js";
import { browserProfilesApi } from "./code-api-profiles.js";
import { browserTimingApi } from "./code-api-timing.js";
import { browserTablesApi } from "./code-api-tables.js";
import { browserWatcherApi } from "./code-api-watcher.js";
import { browserHelpApi } from "./code-api-help.js";
import { browserControlsApi } from "./code-api-controls.js";
import { browserFormApi } from "./code-api-form.js";
import { browserMediaChallengesApi } from "./code-api-media-challenges.js";
import { browserCaptchaApi } from "./code-api-captcha.js";
import { browserMediaApi } from "./code-media-api.js";
import { browserClawsApi } from "./code-api-claws.js";
import { browserRound3ClawsApi } from "./code-api-round3-claws.js";
import { browserVisualMediaClawsApi } from "./code-api-visual-media-claws.js";
import { browserSurfaceApi, browserWindowApi } from "./code-api-surface.js";
import { browserActApi } from "./code-api-act.js";
import { browserSleepApi } from "./code-api-sleep.js";
import { browserSpeedApi } from "./code-api-speed.js";
import { browserMcpApi } from "./code-api-mcp.js";
import { browserL2Api } from "./code-api-l2.js";
import { browserStorageClawsApi } from "./code-api-storage-claws.js";
import { browserWhyApi } from "./code-api-why.js";
import { browserReApi } from "./code-api-re.js";
import { browserPosthocExtractApi } from "./code-api-posthoc-extract.js";
import { browserDemoClawsApi } from "./code-api-demo-claws.js";
import { browserPosthocNetApi } from "./code-api-posthoc-net.js";
import { browserCauseApi } from "./code-api-cause.js";
import { browserWriteFenceApi } from "./code-api-write-fence.js";
import { browserPickApi } from "./code-api-pick.js";
import { browserLiveViewApi } from "./code-api-live-view.js";
import { browserConnectionApi } from "./code-api-connection.js";
import { browserHandoffApi } from "./code-api-handoff.js";
import { browserDecideApi } from "./code-api-decide.js";
import { browserWorkflowApi } from "./code-api-workflow.js";
import { browserAtlasApi } from "./code-api-atlas.js";
import { browserOpsSolverApi } from "./code-api-ops-solver.js";

/** The whole runtime, evaluated into each fresh realm before its first cell. */
export function realmRuntimeSource(evaluate: (source: string) => unknown): void {
  evaluate(
    [
      browserWindowApi,
      browserVisualMediaClawsApi,
      browserSurfaceApi,
      browserMediaApi,
      browserTimingApi,
      browserCodeApi,
      browserParkApi,
      browserSitesApi,
      browserLiveViewApi,
      browserConnectionApi,
      browserHandoffApi,
      browserDecideApi,
      browserWorkflowApi,
      browserContextApi,
      browserRecallApi,
      browserSnipeApi,
      browserChangesApi,
      browserProfilesApi,
      browserTablesApi,
      browserWatcherApi,
      browserHelpApi,
      browserFastApi,
      browserCapabilityApi,
      browserDocumentApi,
      browserPlaywrightApi,
      browserDataApi,
      browserListApi,
      browserReadApi,
      browserGlanceApi,
      browserTargetApi,
      browserScrollersApi,
      browserEventsApi,
      browserRecordingApi,
      browserDemonstrationApi,
      browserControlsApi,
      browserFormApi,
      browserMediaChallengesApi,
      browserCaptchaApi,
      browserActApi,
      browserSleepApi,
      browserPickApi,
      browserSpeedApi,
      browserMcpApi,
      browserClawsApi,
      browserStorageClawsApi,
      browserRound3ClawsApi,
      browserWhyApi,
      browserL2Api,
      browserReApi,
      browserPosthocExtractApi,
      browserDemoClawsApi,
      browserPosthocNetApi,
      browserCauseApi,
      browserWriteFenceApi,
      browserAtlasApi,
      browserOpsSolverApi,
    ].join("\n"),
  );
}
