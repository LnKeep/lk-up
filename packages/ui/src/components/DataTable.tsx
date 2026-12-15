import type { ReactNode } from "react";
import { cx } from "../cx.ts";
import "./DataTable.css";

export interface DataTableColumn<Row> {
  /** Field name used for the default cell value and as the React key. */
  key: string;
  header: ReactNode;
  align?: "start" | "end";
  /** Render the cell in JetBrains Mono (codes, times, tags). */
  mono?: boolean;
  /** Custom cell renderer; defaults to `String(row[key])`. */
  render?: (row: Row) => ReactNode;
}

export interface DataTableProps<Row> {
  columns: ReadonlyArray<DataTableColumn<Row>>;
  rows: ReadonlyArray<Row>;
  rowKey: (row: Row) => string;
  caption?: ReactNode;
  /** Shown in one full-width row when `rows` is empty. */
  empty?: ReactNode;
  className?: string;
}

function defaultCell<Row>(row: Row, key: string): ReactNode {
  const value = (row as Record<string, unknown>)[key];
  return value === null || value === undefined ? "" : String(value);
}

/** A simple table: hairline rows, board-label headers, horizontal scroll on narrow screens. */
export function DataTable<Row>({
  columns,
  rows,
  rowKey,
  caption,
  empty,
  className,
}: DataTableProps<Row>) {
  return (
    <div className={cx("ui-table-scroll", className)}>
      <table className="ui-table">
        {caption ? <caption className="ui-visually-hidden">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.key} scope="col" className={cx(col.align === "end" && "ui-table--end")}>
                {col.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && empty !== undefined ? (
            <tr>
              <td className="ui-table__empty" colSpan={columns.length}>
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {columns.map((col) => (
                  <td
                    key={col.key}
                    className={cx(col.align === "end" && "ui-table--end", col.mono && "ui-mono")}
                  >
                    {col.render ? col.render(row) : defaultCell(row, col.key)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
