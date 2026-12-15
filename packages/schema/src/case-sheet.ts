// The machine Case PDF's numbers (contracts §155; plan F.5): what one machine did to the plant in a
// period, as one pure function over the same inputs the reliability figures read (`ReliabilityStop`,
// `ReliabilityWorkOrder`, `ReliabilityAsset`, §55) plus the machine's maintenance (the rollup of
// `asset-value.ts`, §102.3, §155.4). Nothing here defines a figure of its own: the stops are
// `stopCounts` over the machine and everything under it (`byMachine`), the figures, the top problem
// codes and the stops without a reason are `reliabilityReport`'s, the repeats are `repeatCount` (§154),
// the money is `maintenanceByAsset`'s. The cost of a downtime hour is the plant's setting
// (`org.settings.downtime_hour_cost`, §155.3), read by `downtimeHourCostOf`.

import type { MaintenanceTotals } from "./asset-value.ts";
import { roundMoney } from "./labor.ts";
import {
  byMachine,
  coveredMs,
  cutPeriod,
  type ProblemCodeCount,
  type ReliabilityAsset,
  type ReliabilityFigures,
  type ReliabilityPeriod,
  type ReliabilityStop,
  type ReliabilityWorkOrder,
  reliabilityReport,
  stopCounts,
  type UnspecifiedStops,
} from "./reliability.ts";
import { repeatCount } from "./repeat.ts";

/** The longest period one sheet covers, in days (contracts §155.1). */
export const CASE_PERIOD_MAX_DAYS = 732;
/** How many causes the sheet names. */
export const CASE_TOP_CAUSES = 3;
/** The largest cost of a downtime hour the setting holds (contracts §155.3). */
export const DOWNTIME_HOUR_COST_MAX = 1_000_000_000;

/** A cost of a downtime hour the setting may hold: above 0, at most the maximum, to the cent. */
export function isDowntimeHourCost(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= DOWNTIME_HOUR_COST_MAX &&
    Math.round(value * 100) / 100 === value
  );
}

/** `org.settings.downtime_hour_cost`, or null when absent (the default) or not a valid cost. */
export function downtimeHourCostOf(settings: unknown): number | null {
  if (typeof settings !== "object" || settings === null) return null;
  const raw = (settings as { downtime_hour_cost?: unknown }).downtime_hour_cost;
  return isDowntimeHourCost(raw) ? raw : null;
}

/** What the sheet may say about money: the machine's maintenance, and the plant's cost per hour. */
export interface CaseMoney {
  maintenance: MaintenanceTotals;
  /** `downtimeHourCostOf` the plant's settings; null = not set, no line. */
  downtime_hour_cost: number | null;
}

export interface CaseInput {
  /** A machine (`machineOf(id) === id`); its sub-assemblies and positions count with it. */
  machine_id: string;
  /** `[from, to)`, cut at `now` here. */
  period: ReliabilityPeriod;
  now: number;
  /** The site's stops, work orders and assets (deleted ones included, as the figures read them). */
  stops: readonly ReliabilityStop[];
  workOrders: readonly ReliabilityWorkOrder[];
  assets: readonly ReliabilityAsset[];
  /** Null = the person does not see costs (`seesCosts`): the sheet has no money at all. */
  money: CaseMoney | null;
}

/** The stops of one reason: how many and for how long inside the period. */
export interface CaseReason {
  /** A built-in reason after `reliabilityReason` (a plant reason marked planned reads `planned`). */
  reason: string;
  stops: number;
  ms: number;
}

export interface CaseDowntimeCost {
  rate: number;
  /** The downtime figure in hours, to two decimals (the printed hours times the printed rate give the amount). */
  hours: number;
  amount: number;
}

export interface CaseSheet {
  /** The period cut at now. */
  period: ReliabilityPeriod;
  /** The card's figures for the same machine and period (breakdown stops only). */
  figures: ReliabilityFigures;
  /** The stops without a reason: in the table, in no figure (§144). */
  unspecified: UnspecifiedStops;
  stops: {
    count: number;
    /** Union of all counted stops, each moment once. */
    ms: number;
    reasons: CaseReason[];
  };
  causes: {
    /** Coded problem codes, the most frequent first, at most `CASE_TOP_CAUSES`. */
    top: ProblemCodeCount[];
    /** Work orders fixed in the period that carry no problem code. */
    no_code: number;
  };
  repeats: number;
  /** Null without cost visibility. */
  maintenance: MaintenanceTotals | null;
  /** Null without cost visibility or without the plant's rate. */
  downtime_cost: CaseDowntimeCost | null;
}

const HOUR_MS = 3_600_000;

/** The Case PDF's figures for a machine and a period. */
export function caseSheet(input: CaseInput): CaseSheet {
  const { now } = input;
  const p = cutPeriod(input.period, now);
  const scoped = byMachine(input.stops, input.workOrders, input.assets, input.machine_id);
  const report = reliabilityReport(scoped.stops, scoped.workOrders, scoped.assetIds, p, now);

  // Contracts §155.2: a stop counts when it starts in the period or overlaps it, whatever its reason.
  const counted = scoped.stops.filter((s) => !s.deleted && stopCounts(s, p, now));
  const byReason = new Map<string, ReliabilityStop[]>();
  for (const s of counted) {
    const list = byReason.get(s.reason) ?? [];
    list.push(s);
    byReason.set(s.reason, list);
  }
  const reasons: CaseReason[] = [...byReason.entries()]
    .map(([reason, list]) => ({
      reason,
      stops: list.length,
      ms: coveredMs(list, p.from, p.to),
    }))
    .sort((a, b) => b.ms - a.ms || b.stops - a.stops || (a.reason < b.reason ? -1 : 1));

  const coded = report.top_problem_codes.filter((c) => c.code_id !== null);
  const noCode = report.top_problem_codes.find((c) => c.code_id === null)?.count ?? 0;

  const money = input.money;
  let downtimeCost: CaseDowntimeCost | null = null;
  if (money?.downtime_hour_cost != null) {
    const hours = Math.round(report.figures.downtime_ms / (HOUR_MS / 100)) / 100;
    downtimeCost = {
      rate: money.downtime_hour_cost,
      hours,
      amount: roundMoney(money.downtime_hour_cost * hours),
    };
  }
  return {
    period: p,
    figures: report.figures,
    unspecified: report.unspecified,
    stops: { count: counted.length, ms: coveredMs(counted, p.from, p.to), reasons },
    causes: { top: coded.slice(0, CASE_TOP_CAUSES), no_code: noCode },
    repeats: repeatCount(scoped.workOrders, p, now),
    maintenance: money ? money.maintenance : null,
    downtime_cost: downtimeCost,
  };
}
