import type { CSSProperties, HTMLAttributes, ReactNode } from "react";
import { cx } from "../cx.ts";
import "./Board.css";

export interface BoardProps extends HTMLAttributes<HTMLDivElement> {
  /** Column count, or a full `grid-template-columns` value. Default: auto-fit, min 150px. */
  columns?: number | string;
  /** `board` (default) is the dark board object; `wall` draws the same hairline grid on the wall. */
  tone?: "board" | "wall";
  /** Raise every cell one tonal step. */
  raised?: boolean;
}

/** A matte black panel divided into hairline cells. Children are usually <Cell>s. */
export function Board({
  columns,
  tone = "board",
  raised = false,
  className,
  style,
  children,
  ...rest
}: BoardProps) {
  const template =
    typeof columns === "number"
      ? `repeat(${columns}, minmax(0, 1fr))`
      : (columns ?? "repeat(auto-fit, minmax(150px, 1fr))");
  const vars = { "--ui-board-columns": template } as CSSProperties;
  return (
    <div
      className={cx(
        "ui-board",
        tone === "board" && "on-board",
        raised && "ui-board--raised",
        className,
      )}
      style={{ ...vars, ...style }}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface CellProps extends HTMLAttributes<HTMLDivElement> {
  /** Board label at the top of the cell. */
  label?: ReactNode;
  /** Big tabular value under the label. */
  value?: ReactNode;
  /** Small muted note under the value. */
  note?: ReactNode;
  /** One tonal step up (`bg-2`). */
  raised?: boolean;
  /** Span this many columns. */
  span?: number;
}

/** One cell of a board (or a standalone raised cell on the wall). */
export function Cell({
  label,
  value,
  note,
  raised = false,
  span,
  className,
  style,
  children,
  ...rest
}: CellProps) {
  const spanStyle = span ? { gridColumn: `span ${span}` } : undefined;
  return (
    <div
      className={cx("ui-cell", raised && "ui-cell--raised", className)}
      style={{ ...spanStyle, ...style }}
      {...rest}
    >
      {label ? <span className="ui-cell__label ui-label">{label}</span> : null}
      {value !== undefined && value !== null ? <div className="ui-cell__value">{value}</div> : null}
      {children}
      {note ? <div className="ui-cell__note">{note}</div> : null}
    </div>
  );
}
