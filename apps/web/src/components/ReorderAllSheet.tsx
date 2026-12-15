// Reorder everything below min… on the parts list (plan 6.1 П3; contracts §109.3, §104.9): what the
// Reorder column and the server's auto-PO would order — the reorder proposals of each site
// (`siteProposals`: available, on order counted, the storerooms' own limits and the site's, the
// preferred offer's vendor or the part's own) — grouped per site and vendor; **Create N draft
// purchase orders** writes one draft per group with its lines in **one `writeMany`** (each PO's id
// known before its lines). Parts without a vendor are listed apart and never ordered. Pressing it
// again proposes nothing: the drafts count as on order.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { poTotal, type ReorderProposal } from "@lkup/schema";
import type { LocalWrite } from "@lkup/sync";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  formatCost,
  formatQty,
  formatUnitPrice,
  type PartData,
  useCurrency,
} from "../lib/parts.tsx";
import {
  poCreateWrite,
  poLineCreateWrite,
  siteProposals,
  usePurchasing,
} from "../lib/purchasing.ts";
import { useReservationData } from "../lib/reservations.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { useVendorParts } from "../lib/vendor-parts.ts";
import { useVendors } from "../lib/vendors.ts";
import { useSync } from "../sync/context.tsx";

interface Group {
  key: string;
  site_id: string;
  vendor_id: string;
  lines: ReorderProposal[];
}

/** The proposals of the sites, grouped per site and vendor; parts without a vendor apart. */
export function groupProposals(proposals: readonly ReorderProposal[]): {
  groups: Group[];
  withoutVendor: ReorderProposal[];
} {
  const groups = new Map<string, Group>();
  const withoutVendor: ReorderProposal[] = [];
  for (const p of proposals) {
    if (!p.vendor_id) {
      withoutVendor.push(p);
      continue;
    }
    const key = `${p.site_id}|${p.vendor_id}`;
    const g = groups.get(key) ?? { key, site_id: p.site_id, vendor_id: p.vendor_id, lines: [] };
    g.lines.push(p);
    groups.set(key, g);
  }
  return { groups: [...groups.values()], withoutVendor };
}

/** One draft per group, then its lines — the writes of one `writeMany`; the new POs' ids. */
export function reorderAllWrites(groups: readonly Group[]): {
  writes: LocalWrite[];
  poIds: string[];
} {
  const writes: LocalWrite[] = [];
  const poIds: string[] = [];
  for (const g of groups) {
    const po = poCreateWrite({ site_id: g.site_id, vendor_id: g.vendor_id });
    poIds.push(po.entity_id);
    writes.push(po);
    for (const l of g.lines) {
      writes.push(
        poLineCreateWrite(
          { id: po.entity_id, site_id: g.site_id },
          {
            part_id: l.part_id,
            storeroom_id: l.storeroom_id,
            qty: l.qty,
            unit_price: l.unit_price,
            vendor_part_no: l.vendor_part_no,
          },
        ),
      );
    }
  }
  return { writes, poIds };
}

export function ReorderAllSheet({
  sites,
  siteName,
  data,
  onDone,
}: {
  /** The sites to reorder for (where the person may draft), by name. */
  sites: readonly string[];
  siteName: (id: string) => string;
  data: PartData;
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const currency = useCurrency();
  const purchasing = usePurchasing();
  const offers = useVendorParts();
  const vendors = useVendors();
  const reserved = useReservationData(data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Array<{ id: string; label: string }> | null>(null);

  const { groups, withoutVendor } = useMemo(
    () =>
      groupProposals(
        sites.flatMap((s) =>
          siteProposals(data, purchasing, offers, vendors.byId, s, reserved.held),
        ),
      ),
    [sites, data, purchasing, offers, vendors.byId, reserved.held],
  );
  const roomById = useMemo(
    () => new Map(data.allStorerooms.map((r) => [r.id, r])),
    [data.allStorerooms],
  );
  const vendorName = (id: string) => vendors.byId.get(id)?.name ?? t`Vendor`;
  const several = sites.length > 1;

  async function create(): Promise<void> {
    if (busy || groups.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const { writes, poIds } = reorderAllWrites(groups);
      await sync.writeMany(writes);
      setCreated(
        groups.map((g, i) => ({
          id: poIds[i] as string,
          label: several
            ? `${vendorName(g.vendor_id)} · ${siteName(g.site_id)}`
            : vendorName(g.vendor_id),
        })),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const q = (p: ReorderProposal) =>
    formatQty(p.qty, data.partById.get(p.part_id)?.unit ?? "", i18n.locale);
  const partLabel = (id: string) => {
    const p = data.partById.get(id);
    return p ? (
      <>
        <span className="ui-mono fits__code">{p.code ?? "—"}</span>{" "}
        <span className="fits__name">{p.name}</span>
      </>
    ) : (
      id
    );
  };
  const roomOf = (p: ReorderProposal) =>
    data.roomsOfSite(p.site_id).length > 1 ? roomById.get(p.storeroom_id) : undefined;

  return (
    <section
      className="part__sheet reorder-all"
      aria-label={t`Reorder everything below min`}
      data-testid="reorder-all-sheet"
    >
      <h3 className="wo__sheet-title">
        <Trans>Reorder everything below min</Trans>
      </h3>
      {created ? (
        <div data-testid="reorder-all-done">
          <p role="status">
            <Plural
              value={created.length}
              one="# draft purchase order created. The server numbers it on the next sync."
              other="# draft purchase orders created. The server numbers them on the next sync."
            />
          </p>
          <ul className="reorder-all__done">
            {created.map((c) => (
              <li key={c.id}>
                <Link to={`/purchase-orders/${c.id}`} data-testid="reorder-all-po" data-po={c.id}>
                  {c.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : groups.length === 0 && withoutVendor.length === 0 ? (
        <p className="ui-muted part__note" data-testid="reorder-all-none">
          <Trans>Nothing to reorder: what is below its minimum is on order already.</Trans>
        </p>
      ) : (
        <>
          <p className="ui-muted part__note">
            <Trans>
              What the Reorder column shows, one draft purchase order per vendor and site, at the
              vendor's price. Check the drafts and submit them from Purchase orders.
            </Trans>
          </p>
          {groups.map((g) => {
            const totals = poTotal(g.lines);
            return (
              <div
                key={g.key}
                className="reorder-all__group"
                data-testid="reorder-all-group"
                data-vendor={g.vendor_id}
              >
                <h4 className="reorder-all__vendor">
                  {vendorName(g.vendor_id)}
                  {several ? <span className="ui-muted"> · {siteName(g.site_id)}</span> : null}
                </h4>
                <ul className="moves">
                  {g.lines.map((l) => {
                    const room = roomOf(l);
                    return (
                      <li
                        key={`${l.part_id}|${l.storeroom_id}`}
                        className="moves__item"
                        data-testid="reorder-all-line"
                        data-part={l.part_id}
                        data-qty={l.qty}
                      >
                        <span className="moves__what">
                          <span>{partLabel(l.part_id)}</span>
                          {room ? (
                            <span className="moves__meta ui-muted">{roomLabel(room)}</span>
                          ) : null}
                        </span>
                        <span className="moves__delta ui-mono">{q(l)}</span>
                        <span className="moves__running ui-mono">
                          {l.unit_price === null
                            ? t`no price`
                            : formatUnitPrice(l.unit_price, i18n.locale, currency)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
                <p className="ui-muted part__note">
                  <Trans>Total {formatCost(totals.total, i18n.locale, currency)}</Trans>
                  {totals.without_price > 0 ? (
                    <>
                      {" · "}
                      <Plural
                        value={totals.without_price}
                        one="# line without a price"
                        other="# lines without a price"
                      />
                    </>
                  ) : null}
                </p>
              </div>
            );
          })}
          {withoutVendor.length > 0 ? (
            <div className="reorder-all__group" data-testid="reorder-all-novendor">
              <h4 className="reorder-all__vendor">
                <Trans>Without a vendor</Trans>
              </h4>
              <p className="ui-muted part__note">
                <Trans>
                  These are not ordered: open the part and add a vendor's offer, then reorder again.
                </Trans>
              </p>
              <ul className="moves">
                {withoutVendor.map((l) => (
                  <li
                    key={`${l.site_id}|${l.part_id}|${l.storeroom_id}`}
                    className="moves__item"
                    data-testid="reorder-all-novendor-line"
                    data-part={l.part_id}
                  >
                    <Link to={`/parts/${l.part_id}`} className="moves__what">
                      {partLabel(l.part_id)}
                    </Link>
                    <span className="moves__delta ui-mono">{q(l)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        {!created && groups.length > 0 ? (
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void create()}
            data-testid="reorder-all-confirm"
          >
            <Plural
              value={groups.length}
              one="Create # draft purchase order"
              other="Create # draft purchase orders"
            />
          </Button>
        ) : null}
        <Button disabled={busy} onClick={onDone} data-testid="reorder-all-close">
          {created ? <Trans>Done</Trans> : <Trans>Cancel</Trans>}
        </Button>
      </div>
    </section>
  );
}
