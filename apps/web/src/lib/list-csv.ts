// Export CSV of a list with its current filters (contracts §56): the visible columns of every
// filtered row — not only the hundred on screen — written like the report CSVs of §42 (UTF-8
// with a byte-order mark so Excel reads accents, CRLF line ends) and saved as
// `lkup-<list>-<date>.csv` through `saveBlob` (a download, or the share sheet in the app).
// Contracts §59.3: a numeric cell is just a number (a column's `csv`), a unit its own column.

import type { SavedViewList } from "@lkup/schema";
import type { ListColumn } from "../components/list/types.ts";
import { formatCsv } from "./csv.ts";
import { dateInZone } from "./wo-form.ts";

/** The header row and one record per row, as text. */
export function listCsvRecords<Row>(
  columns: readonly ListColumn<Row>[],
  rows: readonly Row[],
): string[][] {
  return [
    columns.map((c) => c.header),
    ...rows.map((r) => columns.map((c) => (c.csv ?? c.text)(r))),
  ];
}

export function listCsv<Row>(columns: readonly ListColumn<Row>[], rows: readonly Row[]): Blob {
  const text = formatCsv(listCsvRecords(columns, rows));
  return new Blob([`﻿${text}`], { type: "text/csv;charset=utf-8" });
}

/** `lkup-work-orders-2026-09-29.csv`: the list and today's date on this device's calendar. */
export function listFileName(list: SavedViewList, now: number, timeZone?: string): string {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  return `lkup-${list.replaceAll("_", "-")}-${dateInZone(now, zone)}.csv`;
}
