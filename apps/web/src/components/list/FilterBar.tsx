// The filter bar of every list (contracts §56): the search box where the list has one, Views,
// Filter (a panel on the desktop web, a bottom sheet on a phone — the iPhone app), the sort
// select, the result count, Export CSV of every filtered row, **PDF** and **Excel** of every
// filtered row (contracts §70: the server typesets what the bar sends, `lib/list-export.ts`) and
// Print — the browser's print view on the desktop web; in the native app, whose WebView cannot
// print, the same table PDF handed to the share sheet (iOS offers Print there) — then a chip per
// active filter value and Clear. It reads and writes nothing but the query it is handed: the page
// keeps the query in the URL and the rows in the replica; only PDF and Excel call the server.
// Contracts §186.2, below 900 px (`useCompactBar`): one line — the search, Filter and ⋯ (a sheet
// with the exports, the page's buttons and its `moreExtra` rows) — then the page's chips and the
// active-filter chips in one scrollable row, then the count as a small caption; Views, Sort and
// the page's `panelExtra` open inside the Filter sheet. From 900 px: as above, the page's chips
// (`chips`, contracts §186.3) under the first line.

import "./list.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Field, Input, NavIcon, type PageMenuItem, Select } from "@lkup/ui";
import { type ReactNode, useCallback, useId, useState } from "react";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import { listCsv, listFileName } from "../../lib/list-csv.ts";
import {
  fetchTableFile,
  TABLE_MAX_ROWS,
  type TableKind,
  tableBody,
} from "../../lib/list-export.ts";
import {
  activeFilterCount,
  EMPTY_QUERY,
  filterValues,
  isNarrowed,
  type ListQuery,
  withFilter,
} from "../../lib/list-query.ts";
import { parsePeriod } from "../../lib/lists/dates.ts";
import { useNarrowerThan } from "../../lib/narrow.ts";
import { isNativeShell } from "../../lib/server.ts";
import { fieldString, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";
import { FilterPanel, ListPopover } from "./FilterPanel.tsx";
import { ListChips, type ListChipsProps } from "./ListChips.tsx";
import { PrintView, usePrintOnce } from "./PrintView.tsx";
import type { FilterField, ListDef } from "./types.ts";
import { ViewsMenu } from "./ViewsMenu.tsx";

/** Words for one value of a filter: the chip, the print header. */
export function useValueText(): (field: FilterField, value: string) => string {
  const { t, i18n } = useLingui();
  const day = (date: string) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${date}T12:00:00Z`),
    );
  return (field, value) => {
    if (field.chip) return field.chip(value);
    const option = field.options.find((o) => o.value === value);
    if (option) return option.label;
    if (field.kind === "period") {
      const period = parsePeriod(value);
      if (period?.kind === "range") {
        const from = period.from ? day(period.from) : null;
        const to = period.to ? day(period.to) : null;
        if (from && to) return t`${from} to ${to}`;
        if (from) return t`From ${from}`;
        if (to) return t`Until ${to}`;
      }
      if (period?.kind === "last") {
        const days = period.days;
        return t`Last ${days} days`;
      }
    }
    return value;
  };
}

/** The list's filters, search and sort in words, for the print view's header. */
export function useDescribeQuery<Row>(def: ListDef<Row>): (query: ListQuery) => string {
  const { t } = useLingui();
  const valueText = useValueText();
  return (query) => {
    const parts: string[] = [];
    for (const field of def.fields) {
      const values = filterValues(query, field.key);
      if (values.length === 0) continue;
      const label = field.label;
      const words = values.map((v) => valueText(field, v)).join(", ");
      parts.push(`${label}: ${words}`);
    }
    const q = query.q.trim();
    if (q) parts.push(t`Search: “${q}”`);
    if (query.sort) {
      const key = query.sort.key;
      const label = def.sorts.find((s) => s.key === key)?.label ?? key;
      parts.push(
        query.sort.dir === "asc"
          ? t`Sorted by ${label}, ascending`
          : t`Sorted by ${label}, descending`,
      );
    }
    return parts.length > 0 ? parts.join(" · ") : t`All records, no filters`;
  };
}

/** The widest screen the compact bar applies to: the tab bar's frame, below 900 px (§186.2). */
export const COMPACT_BAR_MAX_WIDTH = 899;

/** The filter bar is compact (one line, the caption) below 900 px; the calendar follows it. */
export function useCompactBar(): boolean {
  return useNarrowerThan(COMPACT_BAR_MAX_WIDTH);
}

/** The query without the filters the page shows its own way (they get no chip, no count). */
function withoutKeys(query: ListQuery, keys: readonly string[]): ListQuery {
  if (keys.length === 0) return query;
  const filters = { ...query.filters };
  for (const k of keys) delete filters[k];
  return { ...query, filters };
}

export interface FilterBarProps<Row> {
  def: ListDef<Row>;
  /** The list's query as it filters now (the URL, plus the page's own default if any). */
  query: ListQuery;
  onChange: (next: ListQuery) => void;
  /** Every filtered row in order: the CSV and the print view take them all. */
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** "123 work orders". */
  count: ReactNode;
  countTestId?: string;
  /** The list's name on the print view. */
  title: string;
  /** The search box's placeholder, when the list searches. */
  searchPlaceholder?: string;
  /** Filters the page shows in its own way (the `?asset=` line, the triage tabs): no chip. */
  hideChips?: readonly string[];
  /** More buttons beside Export CSV and Print (the work orders' PDF (zip), contracts §66.3). */
  actions?: ReactNode;
  /**
   * Contracts §138.2: switches the page keeps in its own toolbar on a wide screen and hands to the
   * Filter sheet on a phone (the calendar's Show PM). The bar renders them only on a phone.
   */
  panelExtra?: ReactNode;
  /**
   * Contracts §186.3: the page's chips (Mine | All, the parts' stock filters, the triage tabs),
   * one scrolling row under the bar's first line. A chip with a `field` that is on stands for that
   * filter: no × chip for it and no count in the Filter badge.
   */
  chips?: ListChipsProps;
  /**
   * Contracts §186.2: the page's own rows of the ⋯ sheet (Import CSV, Print labels), below the
   * exports; the page's header shows the same buttons itself from 900 px.
   */
  moreExtra?: readonly PageMenuItem[];
}

export function FilterBar<Row>({
  def,
  query,
  onChange,
  rows,
  rowKey,
  count,
  countTestId,
  title,
  searchPlaceholder,
  hideChips = [],
  actions,
  panelExtra,
  chips,
  moreExtra,
}: FilterBarProps<Row>) {
  const { t, i18n } = useLingui();
  const searchId = useId();
  const sortId = useId();
  const [open, setOpen] = useState(false);
  // Contracts §186.2: the compact layout — one line, the chips, the caption.
  const compact = useCompactBar();
  const [moreOpen, setMoreOpen] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [making, setMaking] = useState<TableKind | null>(null);
  const valueText = useValueText();
  const describe = useDescribeQuery(def);
  const org = fieldString(useLive("org")[0], "name") ?? "";
  const donePrinting = useCallback(() => setPrinting(false), []);
  usePrintOnce(printing, donePrinting);
  const native = isNativeShell();
  const savable = canSaveFiles();
  // Contracts §186.3: a lit chip with a `field` stands for that filter (no × chip, no badge count).
  const chipFields = (chips?.items ?? []).flatMap((c) => (c.active && c.field ? [c.field] : []));
  const hidden = [...hideChips, ...chipFields];
  const filtered = activeFilterCount(withoutKeys(query, hidden));

  async function exportCsv(): Promise<void> {
    setNote(null);
    try {
      const how = await saveBlob(listCsv(def.columns, rows), listFileName(def.list, Date.now()));
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch {
      setNote(t`The file could not be saved.`);
    }
  }

  /** Contracts §70: the table PDF or the Excel file of every filtered row, from the server. */
  async function serverFile(kind: TableKind): Promise<void> {
    setNote(null);
    const max = TABLE_MAX_ROWS;
    if (rows.length > max) {
      setNote(t`One file holds at most ${max} rows. Narrow the filters first.`);
      return;
    }
    setMaking(kind);
    try {
      const body = tableBody(kind, def.list, title, describe(query), def.columns, rows);
      const file = await fetchTableFile(kind, body, i18n.locale);
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch (e) {
      setNote(
        isSyncError(e) && e.code === "too_large"
          ? t`One file holds at most ${max} rows. Narrow the filters first.`
          : t`The file could not be made. Check the connection to the server and try again.`,
      );
    } finally {
      setMaking(null);
    }
  }

  const sortValue = query.sort ? `${query.sort.dir === "desc" ? "-" : ""}${query.sort.key}` : "";
  const valueChips = def.fields.flatMap((field) =>
    hidden.includes(field.key)
      ? []
      : filterValues(query, field.key).map((value) => ({ field, value })),
  );
  const closePanel = useCallback(() => setOpen(false), []);
  const closeMore = useCallback(() => setMoreOpen(false), []);

  // Contracts §138.2: the same Views, Sort and exports sit in the bar on a wide screen and in
  // the Filter sheet / the ⋯ sheet below 900 px.
  const views = (
    <ViewsMenu
      list={def.list}
      spec={def.spec}
      query={query}
      builtIns={def.builtIns}
      onApply={onChange}
    />
  );
  const sort = (
    <Field label={t`Sort`} htmlFor={sortId} className="list-bar__sort">
      <Select
        id={sortId}
        value={sortValue}
        onChange={(e) => {
          const v = e.target.value;
          const desc = v.startsWith("-");
          onChange({
            ...query,
            sort: v ? { key: desc ? v.slice(1) : v, dir: desc ? "desc" : "asc" } : null,
          });
        }}
      >
        <option value="">{def.defaultSort}</option>
        {def.sorts.flatMap((s) => {
          const label = s.label;
          return [
            <option key={s.key} value={s.key}>
              {t`${label}, ascending`}
            </option>,
            <option key={`-${s.key}`} value={`-${s.key}`}>
              {t`${label}, descending`}
            </option>,
          ];
        })}
      </Select>
    </Field>
  );
  const exports = (
    <>
      {savable ? (
        <Button size="sm" onClick={() => void exportCsv()} data-testid="export-csv">
          <Trans>Export CSV</Trans>
        </Button>
      ) : null}
      {savable ? (
        <Button
          size="sm"
          disabled={making !== null}
          onClick={() => void serverFile("pdf")}
          data-testid="list-pdf"
        >
          {making === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
        </Button>
      ) : null}
      {savable ? (
        <Button
          size="sm"
          disabled={making !== null}
          onClick={() => void serverFile("xlsx")}
          data-testid="list-xlsx"
        >
          {making === "xlsx" ? <Trans>Excel…</Trans> : <Trans>Excel</Trans>}
        </Button>
      ) : null}
      {native ? (
        savable ? (
          // Contracts §70.2: the WebView cannot print; the PDF in the share sheet can.
          <Button
            size="sm"
            disabled={making !== null}
            onClick={() => void serverFile("pdf")}
            data-testid="print-list"
          >
            <Trans>Print</Trans>
          </Button>
        ) : null
      ) : (
        <Button
          size="sm"
          className="list-bar__print"
          onClick={() => setPrinting(true)}
          data-testid="print-list"
        >
          <Trans>Print</Trans>
        </Button>
      )}
      {actions}
    </>
  );
  // The × chips of the active filters: compact, only the filters themselves (the sheet clears); wider
  // also the Clear chip whenever the query is narrowed at all.
  const showActive = compact
    ? valueChips.length > 0
    : valueChips.length > 0 || isNarrowed(withoutKeys(query, hidden));
  const active = showActive ? (
    <ul
      className={compact ? "list-bar__chips list-bar__chips--tail" : "list-bar__chips"}
      aria-label={t`Active filters`}
    >
      {valueChips.map(({ field, value }) => {
        const text = `${field.label}: ${valueText(field, value)}`;
        return (
          <li key={`${field.key}=${value}`}>
            <button
              type="button"
              className="list-chip"
              aria-label={t`Remove ${text}`}
              onClick={() =>
                onChange(
                  withFilter(
                    query,
                    field.key,
                    filterValues(query, field.key).filter((v) => v !== value),
                  ),
                )
              }
            >
              <span>{text}</span>
              <span className="list-chip__x" aria-hidden="true">
                ×
              </span>
            </button>
          </li>
        );
      })}
      {compact ? null : (
        <li>
          <button
            type="button"
            className="list-chip list-chip--clear"
            onClick={() => onChange(EMPTY_QUERY)}
            data-testid="clear-filters"
          >
            <Trans>Clear</Trans>
          </button>
        </li>
      )}
    </ul>
  ) : null;
  // Contracts §186.2: «41 work orders · Status, then priority» — the order in the words of the
  // Sort select.
  const sorted = query.sort;
  const label = sorted ? (def.sorts.find((s) => s.key === sorted.key)?.label ?? sorted.key) : "";
  const order = sorted
    ? sorted.dir === "desc"
      ? t`${label}, descending`
      : t`${label}, ascending`
    : def.defaultSort;
  const countText = <span data-testid={countTestId}>{count}</span>;

  return (
    <div className={compact ? "list-bar list-bar--compact" : "list-bar"} data-testid="filter-bar">
      <div className="list-bar__main">
        {def.spec.search ? (
          <Field label={t`Search`} htmlFor={searchId} className="list-bar__search">
            <Input
              id={searchId}
              type="search"
              value={query.q}
              placeholder={searchPlaceholder}
              onChange={(e) => onChange({ ...query, q: e.target.value })}
            />
          </Field>
        ) : null}
        <div className="list-bar__buttons">
          {compact ? null : views}
          <Button
            size="sm"
            className="list-bar__filter"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen((v) => !v)}
            data-testid="filter-button"
          >
            <Trans>Filter</Trans>
            {filtered > 0 ? <span className="list-bar__badge">{filtered}</span> : null}
          </Button>
          {compact ? (
            <button
              type="button"
              className="list-bar__more"
              aria-label={t`More`}
              aria-expanded={moreOpen}
              aria-haspopup="dialog"
              onClick={() => setMoreOpen((v) => !v)}
              data-testid="list-more"
            >
              <NavIcon name="more" />
            </button>
          ) : null}
        </div>
        {compact ? null : sort}
      </div>
      {chips ? <ListChips {...chips} tail={compact ? active : undefined} /> : null}
      {compact && !chips && active ? (
        <div className="list-chips list-chips--tail">{active}</div>
      ) : null}
      {compact ? (
        <p
          className="list-bar__count list-bar__caption ui-muted"
          aria-live="polite"
          data-testid="list-count"
        >
          {countText}
          {" · "}
          {order}
        </p>
      ) : (
        <div className="list-bar__meta">
          <p className="list-bar__count ui-muted" aria-live="polite" data-testid="list-count">
            {countText}
          </p>
          <span className="list-bar__actions">{exports}</span>
        </div>
      )}
      {compact ? null : active}
      {note ? (
        <p className="list-bar__note" role="status">
          {note}
        </p>
      ) : null}
      {open ? (
        <FilterPanel
          fields={def.fields}
          query={query}
          onChange={onChange}
          onClose={closePanel}
          top={
            compact ? (
              <>
                {views}
                {sort}
                {panelExtra}
              </>
            ) : undefined
          }
        />
      ) : null}
      {moreOpen ? (
        <ListPopover
          label={t`More`}
          title={<Trans>More</Trans>}
          onClose={closeMore}
          testId="list-more-sheet"
        >
          <div className="list-bar__sheet-actions">{exports}</div>
          {moreExtra && moreExtra.length > 0 ? (
            <div className="list-more__extra">
              {moreExtra.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={
                    item.destructive
                      ? "list-more__item list-more__item--destructive"
                      : "list-more__item"
                  }
                  disabled={item.disabled}
                  data-testid={item.testId ?? `menu-${item.key}`}
                  onClick={() => {
                    // A choice closes the sheet first, then acts (a dialog it opens is not under it).
                    closeMore();
                    item.onSelect();
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </ListPopover>
      ) : null}
      {printing ? (
        <PrintView
          org={org}
          title={title}
          filters={describe(query)}
          printedAt={new Intl.DateTimeFormat(i18n.locale, {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(Date.now())}
          columns={def.columns}
          rows={rows}
          rowKey={rowKey}
        />
      ) : null}
    </div>
  );
}
