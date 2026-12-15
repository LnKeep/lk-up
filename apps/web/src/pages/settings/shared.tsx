// Pieces shared by the admin screens under /settings (plan 4.2, 5.5, 5.8, 5.11): the admin-only
// gate, the back link, the synced/pending badge, a table that stacks into cards on a phone, and
// the error wording for admin API calls.

import { Trans, useLingui } from "@lingui/react/macro";
import { ROLES, type Role } from "@lkup/schema";
import { cx, EmptyState, StatusBadge } from "@lkup/ui";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { useSync } from "../../sync/context.tsx";
import { useLive, useRole } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";

export function useRoleLabels(): Record<Role, string> {
  const { t } = useLingui();
  return {
    viewer: t({ message: "Viewer", context: "role" }),
    operator: t`Operator`,
    technician: t`Technician`,
    manager: t`Manager`,
    admin: t`Admin`,
  };
}

/** The hint beside «Viewer» in every role picker (contracts §68.1). */
export function useViewerHint(): string {
  const { t } = useLingui();
  return t`Can see everything on their sites, cannot change anything.`;
}

/** True when `role` is at least `minimum` in `ROLES` order. */
export function atLeast(role: Role | null, minimum: Role): boolean {
  return role !== null && ROLES.indexOf(role) >= ROLES.indexOf(minimum);
}

/**
 * The screens under Settings are for a role and up (plan 4.1, 5.11): the administrator for
 * people, rights, devices, the server and security; the manager also reads the organization and
 * the people of their sites. Below that an empty state. While the replica is still empty (before
 * the first bootstrap) the role is unknown and the gate waits.
 *
 * After a server restore the app empties its replica and bootstraps into the new epoch; for that
 * moment it holds no membership at all. The gate keeps the role it last saw for the same person
 * through such an empty moment, so the open screen stays — Settings → Server keeps the restore's
 * outcome on screen instead of flashing "Admins only" and starting over (plan 4.3 item 7).
 */
export function RoleGate({ minimum, children }: { minimum: Role; children: ReactNode }) {
  const { t } = useLingui();
  const sync = useSync();
  const live = useRole();
  const noMemberships = useLive("membership").length === 0;
  const [seen, setSeen] = useState<{ person: string | null; role: Role } | null>(null);
  useEffect(() => {
    if (live !== null) setSeen({ person: sync.personId, role: live });
  }, [live, sync.personId]);
  const role =
    live ?? (noMemberships && seen !== null && seen.person === sync.personId ? seen.role : null);
  if (atLeast(role, minimum)) return children;
  if (role === null && sync.state.lastSyncAt === null && !sync.state.lastError) {
    return (
      <p className="ui-muted settings__waiting" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  return (
    <EmptyState
      title={
        minimum === "admin" ? <Trans>Admins only</Trans> : <Trans>Managers and admins only</Trans>
      }
      description={
        minimum === "admin" ? (
          <Trans>The server, security, devices and rights are managed by administrators.</Trans>
        ) : (
          <Trans>This screen is for managers and administrators.</Trans>
        )
      }
      action={
        <Link to="/settings" className="ui-btn ui-btn--secondary">
          {t`Back to Settings`}
        </Link>
      }
    />
  );
}

/** People and rights are the administrator's (plan 4.1): everyone else sees an empty state. */
export function AdminGate({ children }: { children: ReactNode }) {
  return <RoleGate minimum="admin">{children}</RoleGate>;
}

/** Whether the record still waits in this device's outbox (plan 5.10) or the server confirmed it. */
export function SyncStateBadge({ pending }: { pending: boolean }) {
  const { t } = useLingui();
  return (
    <StatusBadge tone={pending ? "warn" : "run"}>{pending ? t`Pending` : t`Synced`}</StatusBadge>
  );
}

export function formatDateTime(ms: number | null | undefined, locale: string): string {
  if (ms === null || ms === undefined) return "—";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(ms);
}

/** `1.2 MB` style sizes for the snapshot list. */
export function formatBytes(bytes: number, locale: string): string {
  const units = ["B", "kB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits }).format(value)} ${units[unit]}`;
}

/** A short, copyable rendering of the audit `detail` object. */
export function detailText(detail: Record<string, unknown> | null): string {
  if (!detail) return "";
  return Object.entries(detail)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");
}

/**
 * Wording for a failed admin API call; the server's code is shown, never swallowed. A hook,
 * because the lingui macro binds `t` to the component: it cannot travel as a plain argument.
 */
export function useAdminErrorText(): (e: unknown) => string {
  const { t } = useLingui();
  return useCallback(
    (e: unknown) => {
      if (isSyncError(e)) {
        if (e.status === 403) return t`Only administrators may do this (${e.code}).`;
        return t`The server refused the request (${e.code}).`;
      }
      return t`Could not reach the server. Check the connection and try again.`;
    },
    [t],
  );
}

/**
 * Where a cell goes in the two-line row on a phone (docs/DESIGN_NAV.md item 4a, decided
 * 2026-09-26): line 1 is `lead` (the number) + `title` + `end` (on the right); line 2 is `meta`
 * (the value alone: a status badge, a name) and `labeled` (the header as a small label before
 * the value); `hide` leaves the cell out on a phone.
 */
export type PhoneSlot = "lead" | "title" | "end" | "meta" | "labeled" | "hide";

export interface AdminColumn<Row> {
  key: string;
  /** Plain text: it is repeated as the label of a `labeled` cell on a phone. */
  header: string;
  render: (row: Row) => ReactNode;
  align?: "start" | "end";
  mono?: boolean;
  /** The actions cell: a button row under the two lines on a phone, no label. */
  actions?: boolean;
  /**
   * The cell's place on a phone. Default: the first column is the title (a `mono` first column
   * is the lead and the second the title), every other column `labeled`.
   */
  phone?: PhoneSlot;
  /** The list's sort key this header sorts by (contracts §56); the header becomes a button. */
  sortKey?: string;
}

/** The current sort of a table and what a header click does (contracts §56). */
export interface AdminTableSort {
  key: string | null;
  dir: "asc" | "desc";
  onSort: (key: string) => void;
}

/** Each column's place in the phone row (`actions` for the actions cell). */
export function phoneSlots<Row>(
  columns: ReadonlyArray<AdminColumn<Row>>,
): Array<PhoneSlot | "actions"> {
  const leadFirst = columns.length > 1 && columns[0]?.mono === true && !columns[0].actions;
  return columns.map((col, index) => {
    if (col.actions) return "actions";
    if (col.phone) return col.phone;
    if (index === 0) return leadFirst ? "lead" : "title";
    if (index === 1 && leadFirst) return "title";
    return "labeled";
  });
}

export interface AdminTableProps<Row> {
  columns: ReadonlyArray<AdminColumn<Row>>;
  rows: ReadonlyArray<Row>;
  rowKey: (row: Row) => string;
  caption: string;
  empty: ReactNode;
  className?: string;
  /** Sortable headers (`aria-sort`) for the columns with a `sortKey`. */
  sort?: AdminTableSort;
  /**
   * A column before the others — a list's selection box (contracts §79.1). The other columns keep
   * the places on a phone they have without it.
   */
  lead?: AdminColumn<Row>;
}

/**
 * The ui table; below 900 px every row is two lines on paper (docs/DESIGN_NAV.md item 4a, contracts
 * §188.2: a tablet gets the phone's rows): the number, the title and one word on the right, then
 * the status and the rest, then the actions. A link in the title cell opens the row from anywhere
 * on it.
 */
export function AdminTable<Row>({
  columns,
  rows,
  rowKey,
  caption,
  empty,
  className,
  sort,
  lead,
}: AdminTableProps<Row>) {
  const own = phoneSlots(columns);
  const slots = lead ? [lead.phone ?? "lead", ...own] : own;
  const cols = lead ? [lead, ...columns] : columns;
  return (
    <div className={cx("ui-table-scroll", "adm-table-scroll", className)}>
      <table className="ui-table adm-table">
        <caption className="ui-visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {cols.map((col) => {
              const sortKey = sort && col.sortKey ? col.sortKey : null;
              const on = sortKey !== null && sort?.key === sortKey;
              return (
                <th
                  key={col.key}
                  scope="col"
                  className={cx(col.align === "end" && "ui-table--end")}
                  aria-sort={
                    sortKey === null
                      ? undefined
                      : on
                        ? sort?.dir === "desc"
                          ? "descending"
                          : "ascending"
                        : "none"
                  }
                >
                  {sortKey !== null && sort ? (
                    <button
                      type="button"
                      className="adm-table__sort"
                      data-sort={sortKey}
                      onClick={() => sort.onSort(sortKey)}
                    >
                      {col.header}
                      <span className="adm-table__sort-mark" aria-hidden="true">
                        {on ? (sort.dir === "desc" ? "▼" : "▲") : "↕"}
                      </span>
                    </button>
                  ) : (
                    col.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td className="ui-table__empty" colSpan={cols.length}>
                {empty}
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)}>
                {cols.map((col, index) => (
                  <td
                    key={col.key}
                    data-label={slots[index] === "labeled" ? col.header : undefined}
                    className={cx(
                      col.align === "end" && "ui-table--end",
                      col.mono && "ui-mono",
                      col.actions && "adm-table__actions",
                      `adm-cell--${slots[index]}`,
                    )}
                  >
                    {col.render(row)}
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
