// The report builder's facts (contracts §91.1): one per record of a dataset, built from the rows
// the dataset's filters let through, inside the report's period. The pure module lives in
// @lkup/schema (contracts §91.3: the server builds a scheduled report's facts with the same
// code); this file keeps its names here.

export type { MovementExtra, PmExtra, WoExtra, WoMoney } from "@lkup/schema/report-data";
export {
  assetFacts,
  downtimeFacts,
  labourFacts,
  movementFacts,
  pmFacts,
  requestFacts,
  woMoneyById,
  workOrderFacts,
} from "@lkup/schema/report-data";
