// The chips of a list (contracts §186.3, docs/UX_NAV_AUDIT.md finding 4): one row that scrolls
// sideways under the bar's first line, in place of the segments that used to stand above it —
// Mine | All, Locations | Assets | Components, the parts' stock filters, the triage tabs. A chip
// either stands for a filter (`field`: while it is on the bar shows no × chip for that field)
// or is the page's own state. The row keeps the role its control had: a `group` of buttons that
// are `aria-pressed` (several may be on, they filter one list) or a `tablist` of `tab`s.

import { type ReactNode, useEffect, useRef } from "react";

export interface ListChip {
  key: string;
  /** The words of the chip. */
  label: string;
  /** Shown in mono after the label where it warns (overdue, below minimum); part of the name. */
  count?: number;
  active: boolean;
  onSelect(): void;
  /** The filter this chip stands for: while it is on, the bar leaves it out of its chips and badge. */
  field?: string;
  /** Defaults to `list-chip-<key>`. */
  testId?: string;
  /** The DOM id of a tab (`req-tab-new`). */
  id?: string;
}

export interface ListChipsProps {
  items: readonly ListChip[];
  /** The row's accessible name («Which work orders»). */
  label: string;
  /** `tablist` for the Requests rows; every other row is a `group`. */
  role?: "group" | "tablist";
  /** The tab panel the tabs switch (`aria-controls`). */
  controls?: string;
  /** Defaults to `list-chips`. */
  testId?: string;
}

/**
 * `tail` rides at the end of the same scrolling row, outside the group: the bar's × chips of the
 * active filters join the row instead of standing in one of their own (contracts §186.2).
 */
export function ListChips({
  items,
  label,
  role = "group",
  controls,
  testId = "list-chips",
  tail,
}: ListChipsProps & { tail?: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const lit = useRef<HTMLButtonElement>(null);
  // The lit chip is brought into view once, when the row appears (a row that scrolls would
  // otherwise open on its first chip while «Done» is on). The row scrolls, not the page.
  useEffect(() => {
    const scroller = row.current;
    const chip = lit.current;
    if (!scroller || !chip || scroller.scrollWidth <= scroller.clientWidth) return;
    scroller.scrollLeft = chip.offsetLeft - (scroller.clientWidth - chip.offsetWidth) / 2;
  }, []);
  const first = items.findIndex((chip) => chip.active);
  // What a tab and a pressed-button chip share; the roles are literal below.
  const common = (chip: ListChip, at: number) => ({
    ref: at === first ? lit : undefined,
    type: "button" as const,
    id: chip.id,
    className: "list-pick",
    "data-testid": chip.testId ?? `list-chip-${chip.key}`,
    onClick: chip.onSelect,
    children: (
      <>
        <span>{chip.label}</span>
        {chip.count !== undefined ? (
          <span className="list-pick__n ui-mono">{chip.count}</span>
        ) : null}
      </>
    ),
  });
  return (
    <div ref={row} className="list-chips" data-testid={testId}>
      {role === "tablist" ? (
        <div role="tablist" aria-label={label} className="list-chips__set">
          {items.map((chip, at) => (
            <button
              key={chip.key}
              role="tab"
              aria-selected={chip.active}
              aria-controls={controls}
              {...common(chip, at)}
            />
          ))}
        </div>
      ) : (
        <fieldset className="list-chips__set">
          <legend className="ui-visually-hidden">{label}</legend>
          {items.map((chip, at) => (
            <button key={chip.key} aria-pressed={chip.active} {...common(chip, at)} />
          ))}
        </fieldset>
      )}
      {tail}
    </div>
  );
}
