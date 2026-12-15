import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { cx } from "../cx.ts";
import { NavIcon } from "./NavIcon.tsx";
import "./PageMenu.css";

/**
 * One row of a page's «⋯» menu (contracts §182.7). Buttons only: the package has no router, so a
 * page that leads somewhere navigates inside `onSelect`.
 */
export interface PageMenuItem {
  key: string;
  label: string;
  onSelect(): void;
  destructive?: boolean;
  disabled?: boolean;
  /**
   * The page shows this action itself from 900 px (an Edit button in its header's `actions`): the
   * header's own menu leaves it out, the phone's rail menu keeps it.
   */
  narrowOnly?: boolean;
  /** Defaults to `menu-<key>`. */
  testId?: string;
}

export interface PageMenuProps {
  items: readonly PageMenuItem[];
  /** Accessible name of the «⋯» button and of the menu (translated by the caller). */
  label: string;
  /** The button's test id; the panel is `<testId>-sheet`. */
  testId?: string;
  className?: string;
}

/**
 * A «⋯» button and the menu it opens: a bottom sheet of 48 px rows below 600 px, a popover from
 * 600 px (contracts §182.7). Escape and the backdrop close it; a choice closes the menu first and
 * then calls `onSelect`, so a dialog the item opens does not stand under the menu.
 */
export function PageMenu({ items, label, testId = "page-menu", className }: PageMenuProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const closeAndFocus = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);

  // The first row takes the focus, so the arrow keys work at once.
  useEffect(() => {
    if (!open) return;
    rows(panel.current)[0]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") closeAndFocus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, closeAndFocus]);

  function onPanelKey(event: KeyboardEvent<HTMLDivElement>): void {
    const all = rows(panel.current);
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (event.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % all.length;
    else if (event.key === "ArrowUp") next = at <= 0 ? all.length - 1 : at - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = all.length - 1;
    else if (event.key === "Tab") close();
    if (next === null || all.length === 0) return;
    event.preventDefault();
    all[next]?.focus();
  }

  function choose(item: PageMenuItem): void {
    if (item.disabled) return;
    close();
    item.onSelect();
  }

  return (
    <div className={cx("ui-page-menu", className)}>
      <button
        ref={button}
        type="button"
        className="ui-page-menu__button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        data-testid={testId}
        onClick={() => setOpen((was) => !was)}
      >
        <NavIcon name="more" />
      </button>
      {open ? (
        <>
          {/* A pointer affordance only: Escape closes the menu for the keyboard. */}
          <div className="ui-page-menu__backdrop" aria-hidden="true" onClick={closeAndFocus} />
          <div
            id={panelId}
            ref={panel}
            className="ui-page-menu__panel on-board"
            role="menu"
            aria-label={label}
            data-testid={`${testId}-sheet`}
            onKeyDown={onPanelKey}
          >
            {items.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className={cx(
                  "ui-page-menu__item",
                  item.destructive && "ui-page-menu__item--destructive",
                )}
                disabled={item.disabled}
                data-testid={item.testId ?? `menu-${item.key}`}
                onClick={() => choose(item)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** The rows that can be chosen, in order. */
function rows(panel: HTMLElement | null): HTMLButtonElement[] {
  if (!panel) return [];
  return [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
}
