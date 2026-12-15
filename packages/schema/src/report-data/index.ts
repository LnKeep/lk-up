// The data side of a report (contracts §91.1, §91.3): reading a replica's states into the lists'
// rows, the lists' own filters, a site's calendar, the asset and location trees, the facts of
// each dataset and one pure function from a saved report's spec to its facts. The device (the
// builder, `apps/web/src/lib/report-builder/source.tsx`) and the server (the scheduled sending,
// `apps/server/src/sync/report-schedules.ts`) both run it, so a mailed report is what the
// builder shows. Imported as `@lkup/schema/report-data` (not re-exported from the package root:
// several names — `Period`, `addDays` — would clash with the root's).

export * from "./asset-tree.ts";
export * from "./chart.ts";
export * from "./dates.ts";
export * from "./facts.ts";
export * from "./filters.ts";
export * from "./list-query.ts";
export * from "./lists.ts";
export * from "./places.ts";
export * from "./rows.ts";
export * from "./source.ts";
export * from "./state.ts";
export * from "./table.ts";
export * from "./zone.ts";
