// The selection layer of a list (contracts §79.1), which a list opts into: **Select** in the list
// toolbar (the filter bar's actions, on a phone too), a box per row — a first column of the table
// (`selectColumn`, `AdminTable`'s `lead`) or a box in a tree row (`SelectionScope` + `RowBox`) — and the sticky bar
// «N selected · Select all N shown · Change… · Clear». The state lives in `lib/selection.ts`; the
// page decides what Change… does.

import "./selection.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@lkup/ui";
import { createContext, type ReactNode, useContext } from "react";
import type { Selection } from "../../lib/selection.ts";
import type { AdminColumn } from "../../pages/settings/shared.tsx";

/** Select / Done in the list toolbar. */
export function SelectToggle({ selection }: { selection: Selection }) {
  return (
    <Button
      size="sm"
      aria-pressed={selection.on}
      onClick={selection.toggleMode}
      data-testid="select-toggle"
    >
      {selection.on ? <Trans>Done selecting</Trans> : <Trans>Select</Trans>}
    </Button>
  );
}

/** A row's box. */
export function RowBox({
  selection,
  id,
  label,
}: {
  selection: Selection;
  id: string;
  /** What the box picks, for the screen reader ("WO-12 Gearbox noise"). */
  label: string;
}) {
  const { t } = useLingui();
  return (
    <input
      type="checkbox"
      className="list-select__box"
      checked={selection.has(id)}
      onChange={() => selection.toggle(id)}
      aria-label={t`Select ${label}`}
      data-testid="row-select"
      data-id={id}
    />
  );
}

/**
 * The table's first column while Select is on (`AdminTable`'s `lead`: the other columns keep
 * their places on a phone; the box takes the lead slot beside the number); none while it is off.
 */
export function selectColumn<Row>(
  selection: Selection,
  rowKey: (row: Row) => string,
  labelOf: (row: Row) => string,
  header: string,
): AdminColumn<Row> | undefined {
  if (!selection.on) return undefined;
  return {
    key: "__select",
    header,
    phone: "lead",
    render: (row) => <RowBox selection={selection} id={rowKey(row)} label={labelOf(row)} />,
  };
}

const SelectionContext = createContext<Selection | null>(null);

/** Gives the rows of a tree (the Assets page) the selection without threading it through. */
export function SelectionScope({
  selection,
  children,
}: {
  selection: Selection;
  children: ReactNode;
}) {
  return <SelectionContext.Provider value={selection}>{children}</SelectionContext.Provider>;
}

/** The box of a tree row, when Select is on in the scope; nothing otherwise. */
export function ScopedRowBox({ id, label }: { id: string; label: string }) {
  const selection = useContext(SelectionContext);
  if (!selection?.on) return null;
  return <RowBox selection={selection} id={id} label={label} />;
}

/**
 * The sticky bar while Select is on: how many rows are picked among the shown ones, «Select all
 * N shown», the page's actions (Change…, Create PM…) and Clear; after a filter change it says the
 * selection was cleared.
 */
export function SelectionBar({
  selection,
  selected,
  shownIds,
  children,
}: {
  selection: Selection;
  /** How many shown rows are picked. */
  selected: number;
  /** Every row the current filters show, in order. */
  shownIds: readonly string[];
  /** The page's actions on the picked rows. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  if (!selection.on) return null;
  const total = shownIds.length;
  return (
    <section className="list-select" aria-label={t`Selection`} data-testid="selection-bar">
      <p className="list-select__count" aria-live="polite" data-testid="selection-count">
        <Plural value={selected} one="# selected" other="# selected" />
      </p>
      {selection.cleared && selected === 0 ? (
        <p className="list-select__note ui-muted" role="status" data-testid="selection-cleared">
          <Trans>The filters changed, so the selection was cleared.</Trans>
        </p>
      ) : null}
      <div className="list-select__actions">
        {selected < total ? (
          <Button size="sm" onClick={() => selection.selectAll(shownIds)} data-testid="select-all">
            <Plural value={total} one="Select the # shown" other="Select all # shown" />
          </Button>
        ) : null}
        {children}
        {selected > 0 ? (
          <Button size="sm" onClick={selection.clear} data-testid="selection-clear">
            <Trans>Clear</Trans>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
