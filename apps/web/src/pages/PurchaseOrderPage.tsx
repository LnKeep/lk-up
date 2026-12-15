// `/purchase-orders/:id` (plan 6.1 П3; contracts §103): one purchase order — its number, status,
// vendor, site, expected date and note, «Drafted by the server» when the server's rule made it;
// the lines (part, the storeroom to receive into, ordered, received, unit price, cost) with the
// total; the approval (as §78: «Needs approval: $X over $Y», who asked and who decided); the
// actions of its state — Submit, Approve / Reject…, Back to draft, Mark sent, Receive…, Mark
// received, Cancel —, each one `write` or one `writeMany`; while it is a draft its lines (Add a
// line…, the price from the vendor's offer; Add parts to reorder — the proposals of the server's
// auto-PO for this vendor; edit, remove); the invoice (number, amount, date, files); the PDF and
// the CSV for outside purchasing (the server makes them, online only).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  budgetWarnings,
  glOfPart,
  isCountUnit,
  lineCost,
  PO_TRANSITIONS,
  type PoStatus,
  poRemaining,
} from "@lkup/schema";
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  PageHeader,
  Select,
  StatusBadge,
} from "@lkup/ui";
import { type ChangeEvent, type FormEvent, useId, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { GlCodeSelect } from "../components/GlCodeSelect.tsx";
import { RecordHistoryButton } from "../components/RecordHistory.tsx";
import { BlobTooLargeError, useAttach, useBlobSrc } from "../lib/blobs.ts";
import { glCodeLabel, poNeed, useGlCodes, useGlLookup, useSiteBudget } from "../lib/budgets.ts";
import { useOrgSettings } from "../lib/custom-fields.tsx";
import { canSaveFiles, saveBlob } from "../lib/download.ts";
import { usePoStatusLabels } from "../lib/lists/purchase-orders.tsx";
import {
  formatCost,
  formatQty,
  formatUnitPrice,
  type PartRow,
  PartsGate,
  parseQuantity,
  useCurrency,
  usePartData,
  useQuantityProblemText,
} from "../lib/parts.tsx";
import {
  linePriceOf,
  mayDecidePo,
  mayEditPo,
  mayInvoicePo,
  mayMovePo,
  mayReceivePo,
  type PoLineRow,
  type PoView,
  parseMoney,
  parseUnitPrice,
  poApproveWrites,
  poInvoiceWrite,
  poLineCreateWrite,
  poLineDeleteWrite,
  poLineUpdateWrite,
  poNeedsApprovalNow,
  poReceiveWrites,
  poRejectWrites,
  poStatusWrite,
  poSubmitWrites,
  poThreshold,
  siteProposals,
  usePurchasing,
} from "../lib/purchasing.ts";
import { useReservationData } from "../lib/reservations.ts";
import { roomLabel } from "../lib/storerooms.ts";
import { useVendorParts } from "../lib/vendor-parts.ts";
import { useVendors } from "../lib/vendors.ts";
import { fetchServerFile, pdfLang } from "../lib/wo-pdf.ts";
import { usePersonNames, useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, usePendingKeys, useReplica } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";
import { poStatusTone } from "./PurchaseOrdersPage.tsx";
import { SyncStateBadge } from "./settings/shared.tsx";
import "../components/purchasing.css";

export function PurchaseOrderPage() {
  return (
    <PartsGate>
      <PurchaseOrderScreen />
    </PartsGate>
  );
}

type Sheet = "line" | "receive" | "reject" | "cancel" | null;

function PurchaseOrderScreen() {
  const { t, i18n } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const actor = useActor();
  const data = usePurchasing();
  const vendors = useVendors();
  const siteNames = useSiteNames();
  const people = usePersonNames();
  const pending = usePendingKeys();
  const currency = useCurrency();
  const settings = useOrgSettings();
  const labels = usePoStatusLabels();
  const partData = usePartData();
  const [sheet, setSheet] = useState<Sheet>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const po = data.byId.get(id);
  const money = (v: number) => formatCost(v, i18n.locale, currency);
  // Contracts §122.12: a soft note about this year's budget while the order can still change.
  const budget = useSiteBudget(po?.site_id ?? null);

  if (!po) {
    return (
      <>
        <PageHeader title={t`Purchase order`} />
        <EmptyState
          title={<Trans>Purchase order not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
        />
      </>
    );
  }

  const vendor = vendors.byId.get(po.vendor_id);
  const threshold = poThreshold(settings, po.site_id);
  const needs = poNeedsApprovalNow(po, threshold);
  const editable = po.status === "draft" && mayEditPo(actor, po);
  const decide = mayDecidePo(actor, po.site_id);
  const can = (to: PoStatus) => PO_TRANSITIONS[po.status].includes(to) && mayMovePo(actor, po, to);
  const receivable =
    (po.status === "approved" || po.status === "sent" || po.status === "partly_received") &&
    mayReceivePo(actor, po);
  const receiving = po.status === "partly_received" || po.status === "received";
  const now = () => Date.now();

  async function run(writes: Parameters<typeof sync.writeMany>[0]): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (writes.length === 1 && writes[0]) await sync.write(writes[0]);
      else await sync.writeMany(writes);
      setSheet(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const partOf = (partId: string): PartRow | undefined => partData.partById.get(partId);
  const roomOf = (roomId: string) => partData.allStorerooms.find((r) => r.id === roomId);
  const number = po.number ?? t`Number pending`;

  return (
    <div className="po" data-testid="po-page" data-status={po.status}>
      <PageHeader
        title={number}
        label={t`Purchase order`}
        description={vendor?.name ?? ""}
        actions={
          <>
            <PoFiles po={po} />
            {/* Contracts §117: the record's history, from the server's change log. */}
            <RecordHistoryButton entity="purchase_order" id={po.id} />
          </>
        }
      />
      <dl className="po__facts">
        <div>
          <dt>{t`Status`}</dt>
          <dd>
            <StatusBadge tone={poStatusTone(po.status)} data-testid="po-status">
              {labels[po.status]}
            </StatusBadge>{" "}
            {po.auto ? (
              <StatusBadge data-testid="po-auto">{t`Drafted by the server`}</StatusBadge>
            ) : null}{" "}
            {pending.has(`purchase_order/${po.id}`) ? <SyncStateBadge pending /> : null}
          </dd>
        </div>
        <div>
          <dt>{t`Vendor`}</dt>
          <dd data-testid="po-vendor">
            {vendor ? <Link to={`/settings/vendors/${vendor.id}`}>{vendor.name}</Link> : "—"}
            {vendor && [vendor.contact, vendor.phone, vendor.email].some(Boolean) ? (
              <span className="ui-muted">
                {" · "}
                {[vendor.contact, vendor.phone, vendor.email].filter(Boolean).join(" · ")}
              </span>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>{t`Site`}</dt>
          <dd>{siteNames.get(po.site_id) ?? "—"}</dd>
        </div>
        <div>
          <dt>{t`Expected`}</dt>
          <dd data-testid="po-expected">{po.expected_on ?? "—"}</dd>
        </div>
        <div>
          <dt>{t`Total`}</dt>
          <dd className="ui-mono" data-testid="po-total">
            {money(po.totals.total)}
            {po.totals.without_price > 0 ? (
              <span className="ui-muted">
                {" · "}
                {t`${po.totals.without_price} without a price`}
              </span>
            ) : null}
          </dd>
        </div>
        {receiving || po.receivedValue > 0 ? (
          <div>
            <dt>{t`Received value`}</dt>
            <dd className="ui-mono" data-testid="po-received-value">
              {money(po.receivedValue)}
            </dd>
          </div>
        ) : null}
        {po.note ? (
          <div>
            <dt>{t`Note`}</dt>
            <dd>{po.note}</dd>
          </div>
        ) : null}
      </dl>

      {threshold !== null && (po.status === "draft" || po.status === "submitted") ? (
        <p
          className={needs ? "po__approval po__approval--needs" : "po__approval"}
          data-testid="po-needs-approval"
          data-needs={needs ? "yes" : "no"}
        >
          {needs ? (
            po.totals.without_price > 0 ? (
              <Trans>
                Needs approval: a line has no price (approvals over {money(threshold)}).
              </Trans>
            ) : (
              <Trans>
                Needs approval: {money(po.totals.total)} over {money(threshold)}.
              </Trans>
            )
          ) : (
            <Trans>No approval needed: at most {money(threshold)}.</Trans>
          )}
        </p>
      ) : null}

      {budget && (po.status === "draft" || po.status === "submitted") ? (
        <PoBudgetNote po={po} budget={budget} />
      ) : null}

      <div className="wo__buttons po__actions" data-testid="po-actions">
        {po.status === "draft" && (can("submitted") || can("approved")) && !decide ? (
          <Button
            variant="primary"
            disabled={busy || po.lines.length === 0}
            data-testid="po-submit"
            onClick={() => void run(poSubmitWrites(po, threshold, now()))}
          >
            <Trans>Submit</Trans>
          </Button>
        ) : null}
        {po.status === "draft" && decide && needs ? (
          <Button
            disabled={busy || po.lines.length === 0}
            data-testid="po-submit"
            onClick={() => void run(poSubmitWrites(po, threshold, now()))}
          >
            <Trans>Submit</Trans>
          </Button>
        ) : null}
        {(po.status === "draft" || po.status === "submitted") && decide ? (
          <Button
            variant="primary"
            disabled={busy || po.lines.length === 0}
            data-testid="po-approve"
            onClick={() => void run(poApproveWrites(po, now()))}
          >
            <Trans>Approve</Trans>
          </Button>
        ) : null}
        {po.status === "submitted" && decide ? (
          <Button disabled={busy} data-testid="po-reject" onClick={() => setSheet("reject")}>
            <Trans>Reject…</Trans>
          </Button>
        ) : null}
        {po.status === "approved" && can("sent") ? (
          <Button
            variant="primary"
            disabled={busy}
            data-testid="po-mark-sent"
            onClick={() => void run([poStatusWrite(po, "sent", now())])}
          >
            <Trans>Mark sent</Trans>
          </Button>
        ) : null}
        {receivable ? (
          <Button
            variant={po.status === "approved" ? "secondary" : "primary"}
            disabled={busy || sheet === "receive"}
            data-testid="po-receive"
            onClick={() => setSheet("receive")}
          >
            <Trans>Receive…</Trans>
          </Button>
        ) : null}
        {po.status === "partly_received" && can("received") ? (
          <Button
            disabled={busy}
            data-testid="po-mark-received"
            onClick={() => void run([poStatusWrite(po, "received", now())])}
          >
            <Trans>Mark received</Trans>
          </Button>
        ) : null}
        {(po.status === "submitted" || po.status === "approved") && can("draft") ? (
          <Button
            disabled={busy}
            data-testid="po-back-to-draft"
            onClick={() => void run([poStatusWrite(po, "draft", now())])}
          >
            <Trans>Back to draft</Trans>
          </Button>
        ) : null}
        {can("cancelled") && po.receiveState === "none" ? (
          <Button
            variant="danger"
            disabled={busy}
            data-testid="po-cancel"
            onClick={() => setSheet("cancel")}
          >
            <Trans>Cancel the order…</Trans>
          </Button>
        ) : null}
      </div>
      {error ? (
        <p className="wo__error" role="alert" data-testid="po-error">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}

      {sheet === "receive" ? (
        <ReceiveSheet po={po} onDone={() => setSheet(null)} partOf={partOf} roomOf={roomOf} />
      ) : null}
      {sheet === "reject" ? (
        <RejectSheet
          busy={busy}
          onCancel={() => setSheet(null)}
          onReject={(note) => void run(poRejectWrites(po, note, now()))}
        />
      ) : null}
      {sheet === "cancel" ? (
        <Dialog
          title={t`Cancel ${number}?`}
          onClose={() => setSheet(null)}
          closeLabel={t`Keep it`}
          busy={busy}
          data-testid="po-cancel-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                data-testid="po-cancel-confirm"
                onClick={() => void run([poStatusWrite(po, "cancelled", now())])}
              >
                <Trans>Cancel the order</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setSheet(null)}>
                <Trans>Keep it</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>The order stays in the list as cancelled; nothing more is received on it.</Trans>
          </p>
        </Dialog>
      ) : null}

      <section className="wo__section" aria-labelledby="po-lines" data-testid="po-lines">
        <h2 id="po-lines" className="wo__section-title">
          <Trans>Lines</Trans> <span className="ui-muted ui-mono">{po.lines.length}</span>
        </h2>
        {po.lines.length === 0 ? (
          <p className="ui-muted" data-testid="po-lines-empty">
            <Trans>No lines yet: add the parts to order.</Trans>
          </p>
        ) : (
          <ul className="offers">
            {po.lines.map((line) => (
              <LineItem
                key={line.id}
                po={po}
                line={line}
                part={partOf(line.part_id)}
                room={roomOf(line.storeroom_id)}
                editable={editable}
                showReceived={receiving || (po.received.get(line.id) ?? 0) > 0}
                money={money}
              />
            ))}
          </ul>
        )}
        {editable && sheet !== "line" ? (
          <p className="settings__form-actions">
            <Button data-testid="po-add-line" disabled={busy} onClick={() => setSheet("line")}>
              <Trans>Add a line…</Trans>
            </Button>
            <ReorderButton po={po} />
          </p>
        ) : null}
        {editable && sheet === "line" ? <LineForm po={po} onDone={() => setSheet(null)} /> : null}
      </section>

      <InvoiceSection po={po} money={money} />

      {po.approvals.length > 0 ? (
        <section className="wo__section" aria-labelledby="po-approvals" data-testid="po-approvals">
          <h2 id="po-approvals" className="wo__section-title">
            <Trans>Approval</Trans>
          </h2>
          <ul className="po__history">
            {po.approvals.map((a) => (
              <li key={a.id} data-testid="po-approval" data-decision={a.decision}>
                <span className="ui-muted ui-mono">
                  {new Date(a.at).toLocaleString(i18n.locale)}
                </span>{" "}
                {a.decision === "requested" ? (
                  <Trans>{people.get(a.by) ?? "—"} asked for approval</Trans>
                ) : a.decision === "approved" ? (
                  <Trans>
                    {people.get(a.by) ?? "—"} approved up to {money(a.amount ?? 0)}
                  </Trans>
                ) : (
                  <Trans>
                    {people.get(a.by) ?? "—"} rejected it: {a.note ?? ""}
                  </Trans>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** **PDF** and **CSV** of the PO from the server (online only). */
function PoFiles({ po }: { po: PoView }) {
  const { t, i18n } = useLingui();
  const [busy, setBusy] = useState<"pdf" | "csv" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (!canSaveFiles()) return null;
  async function get(kind: "pdf" | "csv"): Promise<void> {
    setBusy(kind);
    setNote(null);
    const path =
      kind === "pdf"
        ? `/api/purchase-orders/${encodeURIComponent(po.id)}/pdf?lang=${pdfLang(i18n.locale)}`
        : `/api/purchase-orders/${encodeURIComponent(po.id)}/csv`;
    try {
      const file = await fetchServerFile(path, `${po.number ?? "purchase-order"}.${kind}`);
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch (e) {
      setNote(
        isSyncError(e) && (e.status === 403 || e.status === 404)
          ? t`The server did not give this file: the purchase order is not on it yet.`
          : t`The file could not be made. Check the connection to the server and try again.`,
      );
    } finally {
      setBusy(null);
    }
  }
  return (
    <span className="settings__badges">
      <Button
        size="sm"
        disabled={busy !== null}
        data-testid="po-pdf"
        onClick={() => void get("pdf")}
      >
        {busy === "pdf" ? <Trans>PDF…</Trans> : <Trans>PDF</Trans>}
      </Button>
      <Button
        size="sm"
        disabled={busy !== null}
        data-testid="po-csv"
        onClick={() => void get("csv")}
      >
        {busy === "csv" ? <Trans>CSV…</Trans> : <Trans>CSV</Trans>}
      </Button>
      {note ? (
        <span className="ui-field__error" role="alert" data-testid="po-file-note">
          {note}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The note above Submit and Approve (contracts §122.12): what is left of this year's budget of the
 * site, of each code the order's priced lines use that has a row, and — when the order would use up
 * more than is left — how far over it goes. Soft: it blocks and disables nothing.
 */
function PoBudgetNote({
  po,
  budget,
}: {
  po: PoView;
  budget: NonNullable<ReturnType<typeof useSiteBudget>>;
}) {
  const { t, i18n } = useLingui();
  const lookup = useGlLookup();
  const codes = useGlCodes();
  const { status, currency } = budget;
  const money = (v: number) => formatCost(v, i18n.locale, currency);
  const need = poNeed(
    po.lines.map((l) => ({
      part_id: l.part_id,
      gl_code_id: l.gl_code_id,
      cost: l.unit_price === null ? null : lineCost(l.qty, l.unit_price),
    })),
    (partId) => (lookup ? glOfPart(partId, lookup) : null),
  );
  const left = money(status.total.remaining ?? 0);
  const all = money(status.total.budget ?? 0);
  const warnings = budgetWarnings(status, need);
  const over = warnings.find((w) => w.gl_code_id === null) ?? warnings[0];
  const overBy = money(over?.over ?? 0);
  const rowsWithNeed = status.byGl.filter(
    (l) =>
      l.gl_code_id !== null && l.budget !== null && l.remaining !== null && need.has(l.gl_code_id),
  );
  return (
    <div
      className="po__budget"
      data-testid="po-budget"
      data-over={warnings.length > 0 ? "yes" : "no"}
    >
      <p>
        {status.total.budget !== null && status.total.remaining !== null
          ? t`Budget left this year: ${left} of ${all}`
          : null}
      </p>
      {rowsWithNeed.map((l) => {
        const row = l.gl_code_id ? codes.byId.get(l.gl_code_id) : undefined;
        const label = glCodeLabel(row).replace(" · ", " ");
        const rest = money(l.remaining ?? 0);
        return (
          <p key={l.gl_code_id} className="ui-muted" data-testid="po-budget-code">
            {t`${label}: ${rest} left`}
          </p>
        );
      })}
      {over ? (
        <p className="po__over" data-testid="po-budget-over">
          {t`This order is ${overBy} over what is left of the budget.`}
        </p>
      ) : null}
    </div>
  );
}

function LineItem({
  po,
  line,
  part,
  room,
  editable,
  showReceived,
  money,
}: {
  po: PoView;
  line: PoLineRow;
  part: PartRow | undefined;
  room: { name: string; code: string; deleted?: boolean } | undefined;
  editable: boolean;
  showReceived: boolean;
  money: (v: number) => string;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const currency = useCurrency();
  const problemText = useQuantityProblemText();
  const ids = { qty: useId(), price: useId(), gl: useId() };
  const lookup = useGlLookup();
  const codes = useGlCodes();
  // Contracts §122.10: the line's own code, else its part's category's.
  const partGlId = lookup ? glOfPart(line.part_id, lookup) : null;
  const lineGl = codes.byId.get(line.gl_code_id ?? partGlId ?? "");
  const lineGlLabel = glCodeLabel(lineGl);
  // The pick is seeded from the line each time Edit opens (review L5 of §122): a pick that was
  // cancelled, or a code someone else gave the line meanwhile, is never carried into the next Save.
  // `glSeed` is what the form opened on; only a pick that differs from it is written.
  const [glId, setGlId] = useState(line.gl_code_id ?? "");
  const [glSeed, setGlSeed] = useState(line.gl_code_id ?? "");
  const [editing, setEditing] = useState(false);
  const [qty, setQty] = useState(String(line.qty));
  const [price, setPrice] = useState(line.unit_price === null ? "" : String(line.unit_price));
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const unit = part?.unit ?? "pc";
  const got = po.received.get(line.id) ?? 0;
  const cost = line.unit_price === null ? null : Math.round(line.qty * line.unit_price * 100) / 100;

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const q = parseQuantity(qty, unit);
    if ("problem" in q) return setProblem(problemText(q.problem, unit));
    const p = parseUnitPrice(price);
    if (p === undefined) return setProblem(t`A unit price has at most four decimals.`);
    setBusy(true);
    try {
      await sync.write(
        poLineUpdateWrite(line, {
          qty: q.qty,
          unit_price: p,
          ...(glId !== glSeed ? { gl_code_id: glId === "" ? null : glId } : {}),
        }),
      );
      setEditing(false);
      setProblem(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="offers__item" data-testid="po-line" data-line={line.id}>
      <span className="offers__head">
        {part ? (
          <Link to={`/parts/${part.id}`} data-testid="po-line-part">
            {[part.code, part.name].filter(Boolean).join(" · ")}
          </Link>
        ) : (
          <span className="ui-muted">{t`Part not on this device`}</span>
        )}
        <span className="ui-mono" data-testid="po-line-qty" data-qty={line.qty}>
          {formatQty(line.qty, unit, i18n.locale)}
        </span>
      </span>
      {lineGl ? (
        <span className="offers__facts ui-muted" data-testid="po-line-gl-code">
          {t`GL code: ${lineGlLabel}`}
        </span>
      ) : null}
      <span className="offers__facts ui-muted">
        {room ? t`Into ${roomLabel(room)}` : null}
        {line.vendor_part_no ? ` · ${line.vendor_part_no}` : ""}
        {" · "}
        {line.unit_price === null
          ? t`No price`
          : `${formatUnitPrice(line.unit_price, i18n.locale, currency)} · ${money(cost ?? 0)}`}
      </span>
      {showReceived ? (
        <span
          className="offers__facts"
          data-testid="po-line-received"
          data-received={got}
          data-rest={poRemaining(line.qty, got)}
        >
          {t`Received ${formatQty(got, unit, i18n.locale)} of ${formatQty(line.qty, unit, i18n.locale)}`}
        </span>
      ) : null}
      {editable && !editing ? (
        <span className="offers__actions">
          <Button
            size="sm"
            data-testid="po-line-edit"
            onClick={() => {
              setGlId(line.gl_code_id ?? "");
              setGlSeed(line.gl_code_id ?? "");
              setEditing(true);
            }}
          >
            <Trans>Edit</Trans>
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            data-testid="po-line-remove"
            onClick={() => void sync.write(poLineDeleteWrite(line))}
          >
            <Trans>Remove</Trans>
          </Button>
        </span>
      ) : null}
      {editable && editing ? (
        <form className="part__sheet" onSubmit={(e) => void save(e)} noValidate>
          <div className="part__fields">
            <Field label={t`Quantity (${unit})`} htmlFor={ids.qty} error={problem ?? undefined}>
              <Input
                id={ids.qty}
                value={qty}
                inputMode="decimal"
                className="ui-mono"
                onChange={(e) => setQty(e.target.value)}
                data-testid="po-line-edit-qty"
              />
            </Field>
            <Field label={t`Unit price`} htmlFor={ids.price} optional={t`optional`}>
              <Input
                id={ids.price}
                value={price}
                inputMode="decimal"
                className="ui-mono"
                onChange={(e) => setPrice(e.target.value)}
              />
            </Field>
            <GlCodeSelect
              id={ids.gl}
              field={t`GL code`}
              value={glId}
              onChange={setGlId}
              siteId={line.site_id}
              inherits="part"
              inheritedId={partGlId}
              testId="po-line-gl"
              disabled={busy}
            />
          </div>
          <div className="wo__buttons">
            <Button type="submit" variant="primary" disabled={busy}>
              <Trans>Save</Trans>
            </Button>
            <Button disabled={busy} onClick={() => setEditing(false)}>
              <Trans>Cancel</Trans>
            </Button>
          </div>
        </form>
      ) : null}
    </li>
  );
}

/** Add a line…: a part of the site (or org-wide), the storeroom, the quantity, the price. */
function LineForm({ po, onDone }: { po: PoView; onDone: () => void }) {
  const { t } = useLingui();
  const sync = useSync();
  const data = usePartData();
  const offers = useVendorParts();
  const problemText = useQuantityProblemText();
  const ids = {
    part: useId(),
    room: useId(),
    qty: useId(),
    price: useId(),
    no: useId(),
    gl: useId(),
  };
  const lookup = useGlLookup();
  const [glId, setGlId] = useState("");
  const parts = useMemo(
    () =>
      data.parts.filter(
        (p) => (p.site_id === null || p.site_id === po.site_id) && !p.merged_into_id,
      ),
    [data.parts, po.site_id],
  );
  const rooms = data.roomsOfSite(po.site_id);
  const [partId, setPartId] = useState(parts[0]?.id ?? "");
  const [roomId, setRoomId] = useState(rooms[0]?.id ?? "");
  const part = parts.find((p) => p.id === partId);
  const start = part ? linePriceOf(offers, part, po.vendor_id, po.site_id) : null;
  const [qty, setQty] = useState("");
  const [price, setPrice] = useState<string | null>(null);
  const [vendorNo, setVendorNo] = useState<string | null>(null);
  const shownPrice = price ?? (start?.unit_price != null ? String(start.unit_price) : "");
  const shownNo = vendorNo ?? start?.vendor_part_no ?? "";
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const taken = po.lines.some((l) => l.part_id === partId && l.storeroom_id === roomId);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !part || !roomId) return;
    if (taken) return setProblem(t`This part is already on the order for that storeroom.`);
    const q = parseQuantity(qty, part.unit);
    if ("problem" in q) return setProblem(problemText(q.problem, part.unit));
    const p = parseUnitPrice(shownPrice);
    if (p === undefined) return setProblem(t`A unit price has at most four decimals.`);
    setBusy(true);
    setProblem(null);
    try {
      await sync.write(
        poLineCreateWrite(po, {
          part_id: part.id,
          storeroom_id: roomId,
          qty: q.qty,
          unit_price: p,
          vendor_part_no: shownNo.trim() || null,
          gl_code_id: glId || null,
        }),
      );
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Add a line`}
      data-testid="po-line-form"
    >
      <div className="part__fields">
        <Field label={t`Part`} htmlFor={ids.part}>
          <Select
            id={ids.part}
            value={partId}
            disabled={busy}
            onChange={(e) => {
              setPartId(e.target.value);
              setPrice(null);
              setVendorNo(null);
            }}
            data-testid="po-line-part-select"
          >
            {parts.map((p) => (
              <option key={p.id} value={p.id}>
                {[p.code, p.name].filter(Boolean).join(" · ")}
              </option>
            ))}
          </Select>
        </Field>
        {rooms.length > 1 ? (
          <Field label={t`Receive into`} htmlFor={ids.room}>
            <Select
              id={ids.room}
              value={roomId}
              disabled={busy}
              onChange={(e) => setRoomId(e.target.value)}
              data-testid="po-line-room"
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {roomLabel(r)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label={part ? t`Quantity (${part.unit})` : t`Quantity`}
          htmlFor={ids.qty}
          error={problem ?? undefined}
        >
          <Input
            id={ids.qty}
            value={qty}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            invalid={problem !== null}
            onChange={(e) => setQty(e.target.value)}
            data-testid="po-line-qty-input"
          />
        </Field>
        <Field label={t`Unit price`} htmlFor={ids.price} optional={t`optional`}>
          <Input
            id={ids.price}
            value={shownPrice}
            inputMode="decimal"
            className="ui-mono"
            disabled={busy}
            onChange={(e) => setPrice(e.target.value)}
            data-testid="po-line-price"
          />
        </Field>
        <Field label={t`Vendor's part number`} htmlFor={ids.no} optional={t`optional`}>
          <Input
            id={ids.no}
            value={shownNo}
            maxLength={80}
            disabled={busy}
            onChange={(e) => setVendorNo(e.target.value)}
          />
        </Field>
        <GlCodeSelect
          id={ids.gl}
          field={t`GL code`}
          value={glId}
          onChange={setGlId}
          siteId={po.site_id}
          inherits="part"
          inheritedId={part && lookup ? glOfPart(part.id, lookup) : null}
          testId="po-line-gl"
          disabled={busy}
        />
      </div>
      {part && start?.unit_price != null && price === null ? (
        <p className="ui-muted part__note" data-testid="po-line-price-from">
          <Trans>The price comes from the vendor's offer or the part's own cost.</Trans>
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || !part || !roomId}
          data-testid="po-line-save"
        >
          <Trans>Add the line</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/**
 * Add parts to reorder: the server's auto-PO proposals for this vendor at this site (on hand + on
 * order at or below the minimum), the ones not on this order yet — one `writeMany`.
 */
function ReorderButton({ po }: { po: PoView }) {
  const sync = useSync();
  const partData = usePartData();
  const purchasing = usePurchasing();
  const offers = useVendorParts();
  const vendors = useVendors();
  // Contracts §109.1: available, as the server's auto-PO reads it.
  const reserved = useReservationData(partData);
  const [busy, setBusy] = useState(false);
  const proposals = useMemo(
    () =>
      siteProposals(partData, purchasing, offers, vendors.byId, po.site_id, reserved.held).filter(
        (p) =>
          p.vendor_id === po.vendor_id &&
          !po.lines.some((l) => l.part_id === p.part_id && l.storeroom_id === p.storeroom_id),
      ),
    [partData, purchasing, offers, vendors.byId, po, reserved.held],
  );
  if (proposals.length === 0) return null;
  async function add(): Promise<void> {
    setBusy(true);
    try {
      await sync.writeMany(
        proposals.map((p) =>
          poLineCreateWrite(po, {
            part_id: p.part_id,
            storeroom_id: p.storeroom_id,
            qty: p.qty,
            unit_price: p.unit_price,
            vendor_part_no: p.vendor_part_no,
          }),
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button disabled={busy} data-testid="po-add-reorder" onClick={() => void add()}>
      <Trans>Add parts to reorder ({proposals.length})</Trans>
    </Button>
  );
}

/**
 * Receive…: each open line with its rest prefilled (0 skips it); more than the rest asks for the
 * tick «Receive more than ordered». One `writeMany` of the receipts and the status.
 */
function ReceiveSheet({
  po,
  onDone,
  partOf,
  roomOf,
}: {
  po: PoView;
  onDone: () => void;
  partOf: (id: string) => PartRow | undefined;
  roomOf: (id: string) => { name: string; code: string } | undefined;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const problemText = useQuantityProblemText();
  const [typed, setTyped] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      po.lines.map((l) => [l.id, String(poRemaining(l.qty, po.received.get(l.id) ?? 0))]),
    ),
  );
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const parsed = po.lines.map((line) => {
    const unit = partOf(line.part_id)?.unit ?? "pc";
    const text = (typed[line.id] ?? "").trim();
    if (text === "" || Number(text.replace(",", ".")) === 0) return { line, unit, qty: 0 };
    const q = parseQuantity(text, unit);
    return "problem" in q
      ? { line, unit, qty: Number.NaN, why: q.problem }
      : { line, unit, qty: q.qty };
  });
  const overLines = parsed.filter(
    (p) => p.qty > poRemaining(p.line.qty, po.received.get(p.line.id) ?? 0) + 1e-9,
  );

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const bad = parsed.find((p) => Number.isNaN(p.qty));
    if (bad && "why" in bad && bad.why) return setProblem(problemText(bad.why, bad.unit));
    if (parsed.every((p) => p.qty === 0)) return setProblem(t`Enter what arrived.`);
    if (overLines.length > 0 && !over)
      return setProblem(t`More than ordered: tick «Receive more than ordered» to go on.`);
    setBusy(true);
    setProblem(null);
    try {
      await sync.writeMany(
        poReceiveWrites(
          po,
          parsed.map((p) => ({ line: p.line, qty: p.qty })),
          Date.now(),
        ),
      );
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="part__sheet"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={t`Receive`}
      data-testid="po-receive-sheet"
    >
      <ul className="offers">
        {parsed.map(({ line, unit, qty }) => {
          const part = partOf(line.part_id);
          const room = roomOf(line.storeroom_id);
          const rest = poRemaining(line.qty, po.received.get(line.id) ?? 0);
          const extra = qty > rest + 1e-9 ? Math.round((qty - rest) * 1e6) / 1e6 : 0;
          return (
            <li key={line.id} className="offers__item">
              <div className="po__receive-row">
                <span>
                  {[part?.code, part?.name].filter(Boolean).join(" · ")}
                  <span className="ui-muted">
                    {" · "}
                    {room ? roomLabel(room) : ""}
                    {" · "}
                    {t`${formatQty(rest, unit, i18n.locale)} to come`}
                  </span>
                </span>
                <Input
                  value={typed[line.id] ?? ""}
                  inputMode={isCountUnit(unit) ? "numeric" : "decimal"}
                  className="ui-mono po__receive-qty"
                  disabled={busy}
                  onChange={(e: ChangeEvent<HTMLInputElement>) =>
                    setTyped({ ...typed, [line.id]: e.target.value })
                  }
                  aria-label={t`Received now: ${[part?.code, part?.name].filter(Boolean).join(" ")}`}
                  data-testid="po-receive-qty"
                  data-line={line.id}
                />
              </div>
              {extra > 0 ? (
                <span className="po__over" data-testid="po-receive-over-line">
                  {t`${formatQty(extra, unit, i18n.locale)} more than ordered`}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {overLines.length > 0 ? (
        <label className="po__over-tick">
          <input
            type="checkbox"
            checked={over}
            onChange={(e) => setOver(e.target.checked)}
            data-testid="po-receive-over"
          />{" "}
          <Trans>Receive more than ordered</Trans>
        </label>
      ) : null}
      {problem ? (
        <p className="ui-field__error" role="alert" data-testid="po-receive-problem">
          {problem}
        </p>
      ) : null}
      <div className="wo__buttons">
        <Button type="submit" variant="primary" disabled={busy} data-testid="po-receive-save">
          <Trans>Receive into stock</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

function RejectSheet({
  busy,
  onCancel,
  onReject,
}: {
  busy: boolean;
  onCancel: () => void;
  onReject: (note: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="part__sheet"
      onSubmit={(e) => {
        e.preventDefault();
        if (note.trim() === "") return setProblem(t`Say why it is rejected.`);
        onReject(note.trim());
      }}
      noValidate
      data-testid="po-reject-sheet"
    >
      <Field label={t`Why`} htmlFor={id} error={problem ?? undefined}>
        <Input
          id={id}
          value={note}
          maxLength={500}
          disabled={busy}
          onChange={(e) => {
            setNote(e.target.value);
            setProblem(null);
          }}
          data-testid="po-reject-note"
        />
      </Field>
      <div className="wo__buttons">
        <Button type="submit" variant="danger" disabled={busy} data-testid="po-reject-confirm">
          <Trans>Reject</Trans>
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
    </form>
  );
}

/** The invoice (contracts §103.7): its number, amount and date, its files; managers write it. */
function InvoiceSection({ po, money }: { po: PoView; money: (v: number) => string }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const attach = useAttach();
  const links = useReplica("attachment_link");
  const may = mayInvoicePo(actor, po);
  const ids = { no: useId(), amount: useId(), date: useId(), file: useId() };
  const fileInput = useRef<HTMLInputElement>(null);
  const [no, setNo] = useState<string | null>(null);
  const [amount, setAmount] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const files = useMemo(() => {
    const out: Array<{ id: string; sha: string }> = [];
    for (const l of links) {
      if (l.cls !== "row" || l.retracted_by !== null || l.fields.retracts != null) continue;
      if (l.fields.entity !== "purchase_order" || l.fields.entity_id !== po.id) continue;
      if (typeof l.fields.blob_sha === "string")
        out.push({ id: l.entity_id, sha: l.fields.blob_sha });
    }
    return out;
  }, [links, po.id]);
  const shownNo = no ?? po.invoice_no ?? "";
  const shownAmount = amount ?? (po.invoice_amount === null ? "" : String(po.invoice_amount));
  const shownDate = date ?? po.invoice_date ?? "";
  const changed = no !== null || amount !== null || date !== null;
  const diff =
    po.invoice_amount !== null && po.receivedValue > 0
      ? Math.round((po.invoice_amount - po.receivedValue) * 100) / 100
      : 0;
  const hasInvoice = po.invoice_no !== null || po.invoice_amount !== null || files.length > 0;
  if (!may && !hasInvoice) return null;

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const value = parseMoney(shownAmount);
    if (value === undefined) return setProblem(t`Enter an amount with at most two decimals.`);
    if (shownDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(shownDate))
      return setProblem(t`Enter the invoice date as a date.`);
    setBusy(true);
    setProblem(null);
    try {
      await sync.write(
        poInvoiceWrite(po, {
          invoice_no: shownNo.trim() || null,
          invoice_amount: value,
          invoice_date: shownDate || null,
        }),
      );
      setNo(null);
      setAmount(null);
      setDate(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    setProblem(null);
    try {
      await attach({
        entity: "purchase_order",
        entity_id: po.id,
        kind: file.type.startsWith("image/") ? "photo" : "document",
        file,
      });
    } catch (e) {
      setProblem(
        e instanceof BlobTooLargeError ? e.message : e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="wo__section" aria-labelledby="po-invoice" data-testid="po-invoice">
      <h2 id="po-invoice" className="wo__section-title">
        <Trans>Invoice</Trans>
      </h2>
      {may ? (
        <form className="part__sheet" onSubmit={(e) => void save(e)} noValidate>
          <div className="part__fields">
            <Field label={t`Invoice number`} htmlFor={ids.no}>
              <Input
                id={ids.no}
                value={shownNo}
                maxLength={80}
                disabled={busy}
                onChange={(e) => setNo(e.target.value)}
                data-testid="po-invoice-no"
              />
            </Field>
            <Field label={t`Amount`} htmlFor={ids.amount}>
              <Input
                id={ids.amount}
                value={shownAmount}
                inputMode="decimal"
                className="ui-mono"
                disabled={busy}
                onChange={(e) => setAmount(e.target.value)}
                data-testid="po-invoice-amount"
              />
            </Field>
            <Field label={t`Date`} htmlFor={ids.date}>
              <Input
                id={ids.date}
                type="date"
                value={shownDate}
                disabled={busy}
                onChange={(e) => setDate(e.target.value)}
                data-testid="po-invoice-date"
              />
            </Field>
          </div>
          <div className="wo__buttons">
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !changed}
              data-testid="po-invoice-save"
            >
              <Trans>Save the invoice</Trans>
            </Button>
            <Button
              disabled={busy}
              data-testid="po-invoice-add-file"
              onClick={() => fileInput.current?.click()}
            >
              <Trans>Add a file</Trans>
            </Button>
          </div>
          <input
            ref={fileInput}
            id={ids.file}
            type="file"
            accept="image/*,application/pdf"
            className="ui-visually-hidden"
            onChange={(e) => void onFile(e)}
            disabled={busy}
            data-testid="po-invoice-file-input"
          />
        </form>
      ) : (
        <p data-testid="po-invoice-facts">
          {[
            po.invoice_no,
            po.invoice_date,
            po.invoice_amount === null ? null : money(po.invoice_amount),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {files.length > 0 ? (
        <p className="offers__actions">
          {files.map((f, i) => (
            <InvoiceFile key={f.id} sha={f.sha} n={i + 1} />
          ))}
        </p>
      ) : null}
      {diff !== 0 ? (
        <p className="po__over" data-testid="po-invoice-diff">
          {diff > 0
            ? t`Invoice ${money(diff)} over the received value`
            : t`Invoice ${money(-diff)} under the received value`}
        </p>
      ) : null}
      {problem ? (
        <p className="ui-field__error" role="alert">
          {problem}
        </p>
      ) : null}
    </section>
  );
}

function InvoiceFile({ sha, n }: { sha: string; n: number }) {
  const { t } = useLingui();
  const src = useBlobSrc(sha);
  const label = t`File ${n}`;
  return src ? (
    <a href={src} target="_blank" rel="noreferrer" data-testid="po-invoice-file">
      {label}
    </a>
  ) : (
    <span className="ui-muted" data-testid="po-invoice-file">
      {t`${label} (uploads when online)`}
    </span>
  );
}
