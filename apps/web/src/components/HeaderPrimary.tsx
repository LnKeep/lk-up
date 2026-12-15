// The one button beside a list's title (contracts §186.1): «New work order», «Add asset»,
// «Report a problem». Below 600 px it reads short — «+ New», «+ Add», «Report» — and keeps the full
// name as its `aria-label` (the visible word is part of the name, WCAG 2.5.3), so a test or a
// reader finds «New work order» on every width. A link where it leads somewhere, a button where
// it opens a form on the page.

import { Button, NavIcon, type PageMenuItem } from "@lkup/ui";
import { Link } from "react-router";
import { usePhone } from "../lib/narrow.ts";

export interface HeaderPrimaryProps {
  /** A path: the button is a link. */
  to?: string;
  /** No path: the button opens something on the page. */
  onClick?: () => void;
  /** The full name: «New work order». */
  label: string;
  /** What a phone shows: «New». */
  short: string;
  testId?: string;
  disabled?: boolean;
}

export function HeaderPrimary({ to, onClick, label, short, testId, disabled }: HeaderPrimaryProps) {
  const phone = usePhone();
  const content = phone ? (
    <>
      <NavIcon name="plus" width={16} height={16} />
      <span>{short}</span>
    </>
  ) : (
    label
  );
  const name = phone ? label : undefined;
  if (to !== undefined) {
    return (
      <Link to={to} className="ui-btn ui-btn--primary" aria-label={name} data-testid={testId}>
        {content}
      </Link>
    );
  }
  return (
    <Button
      variant="primary"
      aria-label={name}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {content}
    </Button>
  );
}

/**
 * Items for a page that shows no filter bar (an empty list): the header's menu carries them, each
 * `narrowOnly` — below 900 px the rail's ⋯ shows them, from 900 the header's `wideActions` already
 * holds the same buttons (contracts §186.1).
 */
export function narrowOnly(items: readonly PageMenuItem[]): PageMenuItem[] {
  return items.map((item) => ({ ...item, narrowOnly: true }));
}
