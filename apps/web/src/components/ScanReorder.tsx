// Scan an empty box → Reorder (plan 6.1 П3; contracts §145): a part opened from its label, a typed
// code or a vendor's barcode (`/parts/:id?from=scan`) offers **Reorder** to a technician and up.
// The tap writes the draft purchase order line itself — the quantity the auto-PO would order were
// the box empty (`emptyBoxProposal`: back to the maximum, plus what open work orders hold, raised to
// the vendor's minimum order), onto the vendor's newest draft of the site or onto a new one, in one
// `writeMany`. Counted once: a part already on order says so and writes nothing; two phones offline
// propose the same derived ids, so the authority keeps the first (`quietDerivedCreateRefusal`).
// Everything reads the replica and writes ordinary pending ops, so it works offline.

import { Trans, useLingui } from "@lingui/react/macro";
import { haptic } from "@lkup/mobile";
import { type HeldByPart, ulid } from "@lkup/schema";
import { Button } from "@lkup/ui";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useSiteZone } from "../lib/budgets.ts";
import { useOnline } from "../lib/doc-open.ts";
import { usePoStatusLabels } from "../lib/lists/purchase-orders.tsx";
import { formatQty, type PartData, type PartRow } from "../lib/parts.tsx";
import {
  draftFor,
  emptyBoxProposal,
  onOrderFor,
  scanReorderIds,
  scanReorderWrites,
  usePurchasing,
} from "../lib/purchasing.ts";
import { useVendorParts } from "../lib/vendor-parts.ts";
import { useVendors } from "../lib/vendors.ts";
import { useSync } from "../sync/context.tsx";
import { useStore } from "../sync/replica.ts";

/** What the tap did, for the line that replaces the button. */
interface Done {
  po_id: string;
  /** `PO-12` of the draft the line joined; null = a new draft, or one the server has not numbered. */
  number: string | null;
  /** The line joined a draft that was already there. */
  existing: boolean;
  vendor_id: string;
  qty: number;
}

export function ScanReorder({
  part,
  data,
  siteId,
  storeroomId,
  held,
}: {
  part: PartRow;
  data: PartData;
  /** The act site and storeroom of the part page. */
  siteId: string;
  storeroomId: string;
  /** What open work orders hold (§109.1), so the box would be ordered back to the maximum plus it. */
  held: HeldByPart;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const store = useStore();
  const online = useOnline();
  const purchasing = usePurchasing();
  const offers = useVendorParts();
  const vendors = useVendors();
  const statusLabel = usePoStatusLabels();
  const zone = useSiteZone(siteId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  const onOrder = useMemo(
    () => onOrderFor(purchasing, siteId, part.id),
    [purchasing, siteId, part.id],
  );
  const box = useMemo(
    () =>
      onOrder
        ? null
        : emptyBoxProposal(
            data,
            purchasing,
            offers,
            vendors.byId,
            siteId,
            storeroomId,
            part.id,
            held,
          ),
    [onOrder, data, purchasing, offers, vendors.byId, siteId, storeroomId, part.id, held],
  );
  const vendorName = (id: string) => vendors.byId.get(id)?.name ?? t`Vendor`;
  const qtyText = (qty: number) => formatQty(qty, part.unit, i18n.locale);
  const proposal = box && "proposal" in box ? box.proposal : null;
  const state = done
    ? "done"
    : onOrder
      ? "on_order"
      : proposal
        ? "ready"
        : ((box as { why: string } | null)?.why ?? "covered");

  async function reorder(): Promise<void> {
    if (busy || !proposal) return;
    setBusy(true);
    setError(null);
    try {
      const draft = draftFor(purchasing, siteId, proposal.vendor_id);
      const ids = await scanReorderIds(
        siteId,
        proposal.vendor_id,
        part.id,
        proposal.storeroom_id,
        Date.now(),
        zone,
      );
      // An id already on the device in any state (a removed line, a day PO past its draft) is not
      // proposed again: this tap is a fresh one.
      const poId = store?.get("purchase_order", ids.po) ? ulid() : ids.po;
      const lineId = store?.get("purchase_order_line", ids.line) ? ulid() : ids.line;
      const note = t`Empty box — scanned`;
      await sync.writeMany(scanReorderWrites(draft, proposal, poId, lineId, note));
      haptic("success");
      setDone({
        po_id: draft?.id ?? poId,
        number: draft?.number ?? null,
        existing: draft !== null,
        vendor_id: proposal.vendor_id,
        qty: proposal.qty,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  let body: React.ReactNode;
  if (done) {
    const number = done.number;
    const vendor = vendorName(done.vendor_id);
    const qty = qtyText(done.qty);
    body = (
      <p role="status" data-testid="part-scan-reorder-done" data-po={done.po_id}>
        {done.existing
          ? number
            ? t`Added to draft ${number} for ${vendor}: ${qty}. A manager sends it.`
            : t`Added to the draft for ${vendor}: ${qty}. A manager sends it.`
          : t`New draft purchase order for ${vendor}: ${qty}. A manager sends it.`}
        {online ? null : (
          <>
            {" "}
            <Trans>Saved on this phone; it goes to the server when the phone is online.</Trans>
          </>
        )}
      </p>
    );
  } else if (onOrder) {
    const label = onOrder.po.number ?? t`a new draft`;
    const status = statusLabel[onOrder.po.status];
    const remaining = qtyText(onOrder.remaining);
    body = (
      <p data-testid="part-scan-reorder-onorder">
        <Trans>
          Already on order:{" "}
          <Link
            to={`/purchase-orders/${onOrder.po.id}`}
            data-testid="part-scan-reorder-po"
            data-po={onOrder.po.id}
          >
            {label}
          </Link>{" "}
          · {status} · {remaining} to come.
        </Trans>
      </p>
    );
  } else if (proposal) {
    const vendor = vendorName(proposal.vendor_id);
    const qty = qtyText(proposal.qty);
    body = (
      <>
        <p className="part__scan-reorder-what" data-testid="part-scan-reorder-what">
          <Trans>
            Box empty? This orders {qty} from {vendor}.
          </Trans>
        </p>
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void reorder()}
          data-testid="part-scan-reorder-button"
        >
          <Trans>Reorder</Trans>
        </Button>
      </>
    );
  } else {
    body = (
      <p className="ui-muted" data-testid="part-scan-reorder-why">
        {state === "no_vendor" ? (
          <Trans>
            No vendor for this part, so it cannot be reordered here. Ask a manager to add one.
          </Trans>
        ) : state === "no_minimum" ? (
          <Trans>This part has no minimum to reorder to. Ask a manager to set one.</Trans>
        ) : (
          <Trans>Nothing to reorder: other storerooms here hold enough.</Trans>
        )}
      </p>
    );
  }

  return (
    <section
      className="part__scan-reorder"
      aria-label={t`Reorder`}
      data-testid="part-scan-reorder"
      data-state={state}
    >
      {body}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
