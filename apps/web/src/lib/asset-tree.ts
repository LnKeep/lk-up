// The asset and location trees of `/assets` (plan 4.2, contracts §21), as pure functions over
// flat rows read from the replica. The module lives in @lkup/schema (contracts §91.3: the server
// runs a scheduled report's asset and location filters with the same functions); this file keeps
// its name here.

export type {
  AssetNode,
  AssetRow,
  LocationNode,
  LocationRow,
  SiteRow,
  SiteTree,
} from "@lkup/schema/report-data";
export {
  buildAssetTree,
  buildLocationTree,
  compareAssets,
  compareLocations,
  countAssets,
  descendantsOf,
  effectiveLocation,
  fold,
  formatPath,
  locationPath,
  nameKey,
  searchAssets,
  treeParent,
  wouldCycle,
} from "@lkup/schema/report-data";
