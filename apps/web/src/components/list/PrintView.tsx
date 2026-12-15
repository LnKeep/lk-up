// The print view of a list (contracts §56, decision 9): every filtered row — not only the hundred
// on screen — in a plain table headed by the organization's name, the list, its filters in words
// and the date, printed by the browser (PDF = "Save as PDF"). It exists only while printing: it
// is rendered into `<body>` beside the app, and `list.css` prints it alone.

import { useLingui } from "@lingui/react/macro";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { ListColumn } from "./types.ts";

export const PRINTING_CLASS = "lkup-list-printing";

export interface PrintViewProps<Row> {
  org: string;
  title: string;
  filters: string;
  /** When the list was printed, as the reader writes dates. */
  printedAt: string;
  columns: readonly ListColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** A last row under the table (a total), one cell per printed column. */
  footer?: readonly string[];
}

export function PrintView<Row>({
  org,
  title,
  filters,
  printedAt,
  columns,
  rows,
  rowKey,
  footer,
}: PrintViewProps<Row>) {
  const { t } = useLingui();
  const printed = columns.filter((c) => !c.csvOnly);
  return createPortal(
    <section className="list-print" aria-label={t`Print view`} data-testid="list-print">
      <header className="list-print__head">
        {org ? <p className="list-print__org">{org}</p> : null}
        <h1 className="list-print__title">{title}</h1>
        <p className="list-print__filters">{filters}</p>
        <p className="list-print__meta">{t`Printed ${printedAt} · ${rows.length} rows`}</p>
      </header>
      <table className="list-print__table">
        <thead>
          <tr>
            {printed.map((c) => (
              <th key={c.key} scope="col">
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)}>
              {printed.map((c) => (
                <td key={c.key}>{c.text(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
        {footer ? (
          <tfoot>
            <tr data-testid="list-print-footer">
              {footer.map((text, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed row of cells, one per column
                <td key={i}>{text}</td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </section>,
    document.body,
  );
}

/**
 * While `printing`: marks the document so the print CSS shows the print view alone, asks the
 * browser to print once the view is in the page, and calls `done` after the dialog closes.
 */
export function usePrintOnce(printing: boolean, done: () => void): void {
  useEffect(() => {
    if (!printing) return;
    const root = document.documentElement;
    root.classList.add(PRINTING_CLASS);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      root.classList.remove(PRINTING_CLASS);
      done();
    };
    window.addEventListener("afterprint", finish);
    // One frame so the portal is laid out before the dialog snapshots the page.
    const frame = window.requestAnimationFrame(() => {
      try {
        window.print();
      } finally {
        // Browsers whose print() returns at once fire `afterprint` later; the others return
        // after the dialog closed and never fire it twice.
        setTimeout(finish, 0);
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("afterprint", finish);
      root.classList.remove(PRINTING_CLASS);
    };
  }, [printing, done]);
}
