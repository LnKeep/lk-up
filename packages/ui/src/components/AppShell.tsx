import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { cx } from "../cx.ts";
import { NavIcon } from "./NavIcon.tsx";
import "./AppShell.css";

export interface AppShellProps {
  /** Brand mark and name, usually a link to `/`. */
  brand: ReactNode;
  /**
   * Primary navigation: up to four links (`<NavLink>` with a `NavIcon` and a label). Rendered as
   * the sidebar on wide screens and as the bottom tab bar on phones.
   */
  nav?: ReactNode;
  /**
   * Secondary navigation: the rest of the links. Rendered under a hairline in the sidebar and
   * inside the "More" sheet on phones.
   */
  secondaryNav?: ReactNode;
  /**
   * The phone's bottom bar before "More", when it differs from `nav` (docs/DESIGN_NAV.md, the
   * decision of 2026-09-26: two role tabs, a raised Scan in the middle, one more role tab). Give
   * the Scan link the class `ui-shell__tab-scan`. Defaults to `nav`.
   */
  tabs?: ReactNode;
  /** The "More" sheet's links, when they differ from `secondaryNav`. Defaults to `secondaryNav`. */
  moreNav?: ReactNode;
  /**
   * The phone's «‹ Parent» (contracts §182.3): below 900 px it takes the brand's place in the top
   * rail; from 900 px the brand stays and this is not shown. Nothing on a root screen.
   */
  back?: ReactNode;
  /**
   * The middle of the top rail from 900 px (contracts §182.5): the search field, centred between
   * the brand and the actions. Not shown on a phone.
   */
  search?: ReactNode;
  /** Right side of the top rail: the unsynced link, the bell, the avatar menu, etc. */
  actions?: ReactNode;
  /** Footer contents (health widget, version). */
  footer?: ReactNode;
  /**
   * How wide the page's text may be (contracts §188.5): `"narrow"` holds a record or a form to
   * `--wrap-narrow` (1 100 px, left, beside the sidebar); without it the content takes the whole
   * `--wrap`, as the lists, Home and the reports do. Sets `data-width` on `<main>`.
   */
  width?: "narrow";
  /** Accessible label of the primary navigation landmark (translated by the caller). */
  navLabel?: string;
  /** Accessible label of the secondary navigation landmark. */
  secondaryNavLabel?: string;
  /** Label of the "More" tab and the sheet it opens. */
  moreLabel?: string;
  /** Label of the sheet's close button. */
  closeLabel?: string;
  /**
   * The head of the More sheet in place of its title row (contracts §182.6): who is signed in. The
   * Close button stays beside it. Without it the sheet's head is `moreLabel`.
   */
  sheetHead?: ReactNode;
  /**
   * Opens and closes the More sheet from outside (contracts §182.3: «‹ More» in the rail opens it).
   * Without `moreOpen` the shell keeps the state itself.
   */
  moreOpen?: boolean;
  onMoreOpenChange?: (open: boolean) => void;
  /** Accessible text of the skip link. */
  skipLabel?: string;
  className?: string;
  children: ReactNode;
}

/**
 * The app frame (plan 4.2 shell). Wide screens: a top rail with the brand and actions, a dark
 * sidebar with the primary and secondary links, the wall with the content, a footer strip.
 * Phones: the top rail, the content, and a fixed bottom tab bar with the primary links (or `tabs`)
 * plus a "More" tab that opens a sheet with the secondary links (or `moreNav`) — the pattern of
 * CMMS apps in the field (MaintainX, Limble, UpKeep) so nothing has to be scrolled sideways to
 * reach a screen. A link with `ui-shell__tab-scan` in the bar is the raised round Scan button.
 */
export function AppShell({
  brand,
  nav,
  secondaryNav,
  tabs,
  moreNav,
  back,
  search,
  actions,
  footer,
  width,
  navLabel,
  secondaryNavLabel,
  moreLabel = "More",
  closeLabel = "Close",
  sheetHead,
  moreOpen: moreOpenProp,
  onMoreOpenChange,
  skipLabel,
  className,
  children,
}: AppShellProps) {
  const [moreOpenOwn, setMoreOpenOwn] = useState(false);
  const controlled = moreOpenProp !== undefined;
  const moreOpen = controlled ? moreOpenProp : moreOpenOwn;
  const setMoreOpen = useCallback(
    (open: boolean) => {
      if (!controlled) setMoreOpenOwn(open);
      onMoreOpenChange?.(open);
    },
    [controlled, onMoreOpenChange],
  );
  const sheetId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const closeMore = useCallback(() => setMoreOpen(false), [setMoreOpen]);
  const barLinks = tabs ?? nav;
  const sheetLinks = moreNav ?? secondaryNav;

  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMore();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen, closeMore]);

  // A tap on any link inside the sheet navigates, so the sheet closes itself.
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!moreOpen || !sheet) return;
    const onClick = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest("a")) closeMore();
    };
    sheet.addEventListener("click", onClick);
    return () => sheet.removeEventListener("click", onClick);
  }, [moreOpen, closeMore]);

  return (
    <div className={cx("ui-shell", className)}>
      {skipLabel ? (
        <a className="ui-shell__skip" href="#main">
          {skipLabel}
        </a>
      ) : null}
      <header className="ui-shell__top on-board">
        <div className="ui-shell__rail">
          {back ? <div className="ui-shell__back">{back}</div> : null}
          <div className={cx("ui-shell__brand", back ? "ui-shell__brand--behind-back" : null)}>
            {brand}
          </div>
          {search ? <div className="ui-shell__search">{search}</div> : null}
          {actions ? <div className="ui-shell__actions">{actions}</div> : null}
        </div>
      </header>

      <div className="ui-shell__body">
        {nav || secondaryNav ? (
          <aside className="ui-shell__side on-board">
            {nav ? (
              <nav className="ui-shell__side-nav" aria-label={navLabel}>
                {nav}
              </nav>
            ) : null}
            {secondaryNav ? (
              <nav
                className="ui-shell__side-nav ui-shell__side-nav--secondary"
                aria-label={secondaryNavLabel}
              >
                {secondaryNav}
              </nav>
            ) : null}
          </aside>
        ) : null}
        <main id="main" className="ui-shell__main" data-width={width}>
          <div className="ui-shell__content">{children}</div>
        </main>
      </div>
      {footer ? (
        <footer className="ui-shell__footer on-board">
          <div className="ui-shell__footer-inner">{footer}</div>
        </footer>
      ) : null}

      {barLinks ? (
        <nav className="ui-shell__tabs on-board" aria-label={navLabel}>
          {barLinks}
          {sheetLinks ? (
            <button
              type="button"
              className="ui-shell__tab-more"
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              aria-controls={sheetId}
              onClick={() => setMoreOpen(!moreOpen)}
            >
              <NavIcon name="more" />
              <span>{moreLabel}</span>
            </button>
          ) : null}
        </nav>
      ) : null}

      {sheetLinks ? (
        <div
          className={cx("ui-shell__sheet-root", moreOpen && "ui-shell__sheet-root--open")}
          hidden={!moreOpen}
        >
          <button
            type="button"
            className="ui-shell__backdrop"
            aria-label={closeLabel}
            tabIndex={-1}
            onClick={closeMore}
          />
          <div
            id={sheetId}
            ref={sheetRef}
            className="ui-shell__sheet on-board"
            role="dialog"
            aria-modal="true"
            aria-label={moreLabel}
          >
            <div className="ui-shell__sheet-head">
              {sheetHead ?? <span className="ui-shell__sheet-title">{moreLabel}</span>}
              <button type="button" className="ui-shell__sheet-close" onClick={closeMore}>
                {closeLabel}
              </button>
            </div>
            <nav className="ui-shell__sheet-nav" aria-label={secondaryNavLabel}>
              {sheetLinks}
            </nav>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A small count pill (unread notifications): on the bell in the top rail. Decorative; the caller
 * says the number in words for screen readers.
 */
export function CountBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span className={cx("ui-count", className)} aria-hidden="true" data-testid="count-badge">
      {count > 99 ? "99+" : count}
    </span>
  );
}
