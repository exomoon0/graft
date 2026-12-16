// In-page selective JSON slicing. The pure core lives in the site-mapper package so the daemon,
// the benchmark and the page code all run the same implementation; this module is the engine's
// door to it, and the page-code builder lives in code-api-data.ts.
export {
  DEFAULT_MAX_BYTES,
  selectJson,
  selectJsonAll,
  selectJsonSource,
  type JsonPath,
  type JsonSelect,
  type JsonSelectInput,
  type JsonSelection,
  type SelectJsonOptions,
  type SelectJsonResult,
} from "@browserkit/site-mapper/select-json";
