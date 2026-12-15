// The machine Case PDF on the device (contracts §155.5): which period a choice stands for, and the
// path of the server's sheet. The numbers are made on the server (`GET /api/assets/:id/case.pdf`);
// nothing here reads the replica. **Last 90 days** is the machine card's own window (`assetWindow`),
// so the sheet's figures equal the Reliability block's.

import { CASE_PERIOD_MAX_DAYS, type ReliabilityPeriod } from "@lkup/schema";
import { assetWindow } from "./reliability.ts";
import { customPeriod } from "./reports.ts";
import { pdfLang } from "./wo-pdf.ts";

export type CasePeriodKind = "last90" | "last12" | "custom";
export const CASE_PERIOD_KINDS: readonly CasePeriodKind[] = ["last90", "last12", "custom"];

const DAY_MS = 86_400_000;

/** Why a custom range cannot be sent yet. */
export type CasePeriodProblem = "incomplete" | "reversed" | "too_long";

/**
 * The period a choice stands for: the card's 90 days; twelve months back from the start of today to
 * the start of tomorrow, on the device's calendar (as the card's window); or two dates of the machine's
 * site's zone, the first day's start to the day after the last one.
 */
export function casePeriodOf(
  kind: CasePeriodKind,
  now: number,
  zone: string,
  fromDate: string,
  toDate: string,
): { period: ReliabilityPeriod } | { problem: CasePeriodProblem } {
  if (kind === "last90") return { period: assetWindow(now) };
  if (kind === "last12") {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const from = new Date(today);
    from.setMonth(from.getMonth() - 12);
    const to = new Date(today);
    to.setDate(to.getDate() + 1);
    return { period: { from: from.getTime(), to: to.getTime() } };
  }
  if (fromDate === "" || toDate === "") return { problem: "incomplete" };
  const period = customPeriod(fromDate, toDate, zone);
  if (period === null) return { problem: "reversed" };
  if ((period.to - period.from) / DAY_MS > CASE_PERIOD_MAX_DAYS) return { problem: "too_long" };
  return { period };
}

/** `/api/assets/<id>/case.pdf?from=…&to=…&lang=…`. */
export function casePdfPath(assetId: string, period: ReliabilityPeriod, locale: string): string {
  const q = new URLSearchParams({
    from: String(period.from),
    to: String(period.to),
    lang: pdfLang(locale),
  });
  return `/api/assets/${encodeURIComponent(assetId)}/case.pdf?${q.toString()}`;
}
