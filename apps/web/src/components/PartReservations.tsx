// «Reserved by work order» on the part page (contracts §105.9): a line per open work order and
// storeroom that still holds some of this part — the work order's number and title (a link), the
// storeroom when its site has several (or the line is in a removed one), the site for an
// org-wide part, the quantity held — and the total. Hidden while nothing is held. What a line
// holds is the projection of `lib/reservations.ts`: a done, closed or removed work order holds
// nothing, so it is gone from here without a write. Contracts §114.2: a line the storeroom cannot
// cover (every open work order's hold counted) says when the part may arrive — the same ETA, draft
// or «N short · nothing on order» the work order's Reserved block shows (`ReservedEta`).

import { Trans, useLingui } from "@lingui/react/macro";
import { useId, useMemo } from "react";
import { Link } from "react-router";
import { formatQty, type PartData, type PartRow } from "../lib/parts.tsx";
import { etaLinesOf, usePurchasing } from "../lib/purchasing.ts";
import type { ReservationData } from "../lib/reservations.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { ReservedEta } from "./ReservedParts.tsx";

export function PartReservations({
  part,
  data,
  reserved,
  siteName,
}: {
  part: PartRow;
  data: PartData;
  reserved: ReservationData;
  siteName: (siteId: string) => string;
}) {
  const { t, i18n } = useLingui();
  const titleId = useId();
  // Contracts §114.2: the open PO lines, for the ETA of a line the shelf cannot cover.
  const purchasing = usePurchasing();
  const etaLines = useMemo(() => etaLinesOf(purchasing), [purchasing]);
  const lines = reserved.lines
    .filter((l) => l.part_id === part.id && l.held > 0)
    .sort((a, b) => {
      const wa = reserved.workOrders.get(a.work_order_id)?.number ?? "";
      const wb = reserved.workOrders.get(b.work_order_id)?.number ?? "";
      return (
        wa.localeCompare(wb, undefined, { numeric: true }) ||
        (a.storeroom_id < b.storeroom_id ? -1 : 1)
      );
    });
  if (lines.length === 0) return null;
  const total = lines.reduce((sum, l) => sum + l.held, 0);
  const roomById = new Map(data.allStorerooms.map((r) => [r.id, r]));
  return (
    <section className="wo__section" aria-labelledby={titleId} data-testid="part-reserved">
      <h2 id={titleId} className="wo__section-title">
        <Trans>Reserved by work order</Trans>
      </h2>
      <ul className="moves part__sites">
        {lines.map((l) => {
          const wo = reserved.workOrders.get(l.work_order_id);
          const room = roomById.get(l.storeroom_id);
          const several = room ? data.roomsOfSite(room.site_id).length > 1 || room.deleted : false;
          return (
            <li
              key={`${l.work_order_id}|${l.storeroom_id}`}
              className="moves__item"
              data-testid="part-reserved-line"
              data-wo={l.work_order_id}
            >
              <span className="moves__what">
                <Link to={`/work-orders/${l.work_order_id}`} className="moves__reason">
                  <span className="ui-mono">{wo?.number ?? t`Numbering…`}</span> {wo?.title ?? ""}
                </Link>
                {room && (several || part.site_id === null) ? (
                  <span className="moves__meta ui-muted">
                    {part.site_id === null ? `${siteName(room.site_id)} · ` : ""}
                    {roomLabel(room)}
                  </span>
                ) : null}
                <ReservedEta
                  line={l}
                  unit={part.unit}
                  data={data}
                  reserved={reserved}
                  etaLines={etaLines}
                  scope="part"
                />
              </span>
              <span
                className="moves__delta ui-mono"
                data-testid="part-reserved-held"
                data-held={l.held}
              >
                {formatQty(l.held, part.unit, i18n.locale)}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="ui-muted part__note" data-testid="part-reserved-total">
        <Trans>
          Held for open work orders: {formatQty(total, part.unit, i18n.locale)}. Closing or
          cancelling a work order releases what it still holds.
        </Trans>
      </p>
    </section>
  );
}
