// Vendor prices on the part page and on the Reorder lines (plan 6.1 П3; contracts §101.4).
// `PartOffers` is the part page's section **Vendors and prices**: each live offer — the vendor, its
// scope for an org-wide part, the vendor's part number, unit price, lead time and minimum order, a
// «Preferred» badge; managers add, edit, make preferred (one `writeMany`: the old one unmarked
// first) and remove. `ReorderFrom` is what a Reorder line says about whom to order from: the
// preferred offer for that site (vendor, price, lead time) or, without one, the part's own vendor
// (§84.3). Both render nothing while the `vendors` module is off.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { LEAD_TIME_DAYS_MAX, VENDOR_PART_NO_MAX, VENDOR_PART_NOTE_MAX } from "@lkup/schema";
import { Button, Dialog, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { formatQty, formatUnitPrice, type PartRow, useCurrency } from "../lib/parts.tsx";
import {
  checkOfferForm,
  makePreferredWrites,
  mayWriteOffer,
  type OfferForm,
  type OfferProblem,
  offerForm,
  offerLive,
  offerScopes,
  offerVendors,
  offerWrites,
  preferredOffer,
  useVendorParts,
  type VendorPartRow,
} from "../lib/vendor-parts.ts";
import { useVendors } from "../lib/vendors.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor } from "../sync/replica.ts";
import { onlyWithModule } from "./ModuleOnly.tsx";
import { useVendorName } from "./VendorFact.tsx";
import "./vendor-offers.css";

/** «5 days» (a lead time). */
function LeadTime({ days }: { days: number }) {
  return <Plural value={days} one="# day" other="# days" />;
}

/** The facts of one offer on one line: number, price, lead time, minimum order. */
function OfferFacts({ offer, unit }: { offer: VendorPartRow; unit: string }) {
  const { t, i18n } = useLingui();
  const currency = useCurrency();
  const bits: Array<{ key: string; testId?: string; mono?: boolean; node: ReactNode }> = [];
  if (offer.vendor_part_no) bits.push({ key: "no", mono: true, node: offer.vendor_part_no });
  if (offer.unit_price !== null)
    bits.push({
      key: "price",
      testId: "offer-price",
      node: formatUnitPrice(offer.unit_price, i18n.locale, currency),
    });
  if (offer.lead_time_days !== null)
    bits.push({
      key: "lead",
      testId: "offer-lead",
      node: <LeadTime days={offer.lead_time_days} />,
    });
  if (offer.min_order_qty !== null) {
    const qty = formatQty(offer.min_order_qty, unit, i18n.locale);
    bits.push({ key: "moq", node: t`min. order ${qty}` });
  }
  if (bits.length === 0) return <span className="ui-muted">{t`No price yet`}</span>;
  return (
    <>
      {bits.map((b, i) => (
        <span key={b.key}>
          {i > 0 ? " · " : null}
          <span className={b.mono ? "ui-mono" : undefined} data-testid={b.testId}>
            {b.node}
          </span>
        </span>
      ))}
    </>
  );
}

function ReorderFromBody({
  part,
  siteId,
  variant,
  testId,
}: {
  part: PartRow;
  /** The site the Reorder line is about (a site's part: its own). */
  siteId: string | null;
  /** `row`: the parts list's cell (the vendor's name first); `line`: « · from Acme · $12.50». */
  variant: "row" | "line";
  testId: string;
}) {
  const { t, i18n } = useLingui();
  const currency = useCurrency();
  const offers = useVendorParts();
  const vendors = useVendors();
  const vendorName = useVendorName();
  const offer = preferredOffer(offers, part, siteId, vendors.byId);
  const name = offer
    ? (vendors.byId.get(offer.vendor_id)?.name ?? null)
    : vendorName(part.vendor_id);
  if (!name) return null;
  const price =
    offer?.unit_price != null ? formatUnitPrice(offer.unit_price, i18n.locale, currency) : null;
  const lead = offer?.lead_time_days ?? null;
  const tail = (
    <>
      {price ? <span data-testid="reorder-price">{` · ${price}`}</span> : null}
      {lead !== null ? (
        <span data-testid="reorder-lead">
          {" · "}
          <LeadTime days={lead} />
        </span>
      ) : null}
    </>
  );
  if (variant === "row") {
    return (
      <span
        className="ui-muted part-row__vendor"
        data-testid={testId}
        data-offer={offer?.id ?? undefined}
      >
        {name}
        {tail}
      </span>
    );
  }
  return (
    <span className="ui-muted" data-testid={testId} data-offer={offer?.id ?? undefined}>
      {" · "}
      {t`from ${name}`}
      {tail}
    </span>
  );
}

/** Whom to order from on a Reorder line (contracts §101.4, §84.3); nothing without a vendor. */
export const ReorderFrom = onlyWithModule("vendors", ReorderFromBody);

function PartOffersBody({ part }: { part: PartRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const offers = useVendorParts();
  const vendors = useVendors();
  const siteNames = useSiteNames();
  const [editing, setEditing] = useState<VendorPartRow | "new" | null>(null);
  const [removing, setRemoving] = useState<VendorPartRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const orgWide = part.site_id === null;
  const mine = useMemo(
    () =>
      offers
        .filter((o) => o.part_id === part.id && offerLive(o, vendors.byId))
        .sort(
          (a, b) =>
            Number(a.site_id !== null) - Number(b.site_id !== null) ||
            (siteNames.get(a.site_id ?? "") ?? "").localeCompare(
              siteNames.get(b.site_id ?? "") ?? "",
            ) ||
            Number(b.preferred) - Number(a.preferred) ||
            (vendors.byId.get(a.vendor_id)?.name ?? "").localeCompare(
              vendors.byId.get(b.vendor_id)?.name ?? "",
            ),
        ),
    [offers, part.id, vendors, siteNames],
  );
  const scopes = useMemo(
    () => offerScopes(part, actor?.site_ids ?? []).filter((s) => mayWriteOffer(actor, s)),
    [part, actor],
  );
  const scopeName = (siteId: string | null) =>
    siteId === null ? t`All sites` : (siteNames.get(siteId) ?? t`Another site`);

  async function run(writes: Parameters<typeof sync.writeMany>[0], after?: () => void) {
    if (busy || writes.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await sync.writeMany(writes);
      after?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const removingName = removing ? (vendors.byId.get(removing.vendor_id)?.name ?? "") : "";
  return (
    <section className="wo__section" aria-labelledby="part-offers-title" data-testid="part-offers">
      <h2 id="part-offers-title" className="wo__section-title">
        <Trans>Vendors and prices</Trans>
      </h2>
      {mine.length === 0 ? (
        <p className="ui-muted" data-testid="part-offers-empty">
          <Trans>No vendor offers this part yet.</Trans>
        </p>
      ) : (
        <ul className="offers">
          {mine.map((o) => {
            const vendor = vendors.byId.get(o.vendor_id);
            const may = mayWriteOffer(actor, o.site_id);
            return (
              <li key={o.id} className="offers__item" data-testid="part-offer" data-offer={o.id}>
                <span className="offers__head">
                  <Link to={`/settings/vendors/${o.vendor_id}`} data-testid="offer-vendor">
                    {vendor?.name ?? o.vendor_id}
                  </Link>
                  {orgWide ? (
                    <StatusBadge data-testid="offer-scope">{scopeName(o.site_id)}</StatusBadge>
                  ) : null}
                  {o.preferred ? (
                    <StatusBadge tone="run" data-testid="offer-preferred">
                      <Trans>Preferred</Trans>
                    </StatusBadge>
                  ) : null}
                </span>
                <span className="offers__facts">
                  <OfferFacts offer={o} unit={part.unit} />
                </span>
                {o.note ? <span className="offers__facts ui-muted">{o.note}</span> : null}
                {may ? (
                  <span className="offers__actions">
                    {!o.preferred ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        data-testid="offer-make-preferred"
                        onClick={() => void run(makePreferredWrites(o, offers))}
                      >
                        <Trans>Make preferred</Trans>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      data-testid="offer-edit"
                      onClick={() => setEditing(o)}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      data-testid="offer-remove"
                      onClick={() => setRemoving(o)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {scopes.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button data-testid="offer-new" disabled={busy} onClick={() => setEditing("new")}>
            <Trans>Add an offer</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <OfferFormPanel
          key={editing === "new" ? "new" : editing.id}
          part={part}
          offer={editing === "new" ? null : editing}
          offers={offers}
          scopes={editing === "new" ? scopes : [editing.site_id]}
          scopeName={scopeName}
          onDone={() => setEditing(null)}
        />
      ) : null}
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
      {removing ? (
        <Dialog
          title={t`Remove the offer of ${removingName}?`}
          onClose={() => setRemoving(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="offer-remove-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() =>
                  void run(
                    [
                      {
                        entity: "vendor_part",
                        entity_id: removing.id,
                        kind: "delete",
                        payload: {},
                      },
                    ],
                    () => setRemoving(null),
                  )
                }
              >
                <Trans>Remove</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRemoving(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The part keeps its other offers; the Reorder line falls back to them or to the part's
              vendor.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}

/** The part page's **Vendors and prices** (contracts §101.4). */
export const PartOffers = onlyWithModule("vendors", PartOffersBody);

function OfferFormPanel({
  part,
  offer,
  offers,
  scopes,
  scopeName,
  onDone,
}: {
  part: PartRow;
  offer: VendorPartRow | null;
  offers: readonly VendorPartRow[];
  /** The scopes this person may write here (the offer's own when editing). */
  scopes: ReadonlyArray<string | null>;
  scopeName: (siteId: string | null) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const vendors = useVendors();
  const ids = {
    scope: useId(),
    vendor: useId(),
    no: useId(),
    price: useId(),
    lead: useId(),
    moq: useId(),
    note: useId(),
  };
  const [form, setForm] = useState<OfferForm>(() => offerForm(offer, scopes[0] ?? part.site_id));
  const [problem, setProblem] = useState<{ field: keyof OfferForm; problem: OfferProblem } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const choices = offerVendors(vendors.live, form.site_id);
  const kept =
    offer && !choices.some((v) => v.id === offer.vendor_id)
      ? vendors.byId.get(offer.vendor_id)
      : undefined;
  const problemText: Record<OfferProblem, string> = {
    vendor: t`Choose a vendor. Managers add vendors in Settings → Vendors.`,
    out_of_scope: t`This vendor does not serve that site.`,
    duplicate: t`This vendor already has an offer for this part here; edit it instead.`,
    price: t`Enter a price of zero or more.`,
    price_places: t`Up to 4 decimal places.`,
    lead_time: t`Enter whole days, at most ${LEAD_TIME_DAYS_MAX}.`,
    min_order: t`Enter a quantity above zero.`,
    long: t`This is too long.`,
  };
  const errorOf = (field: keyof OfferForm) =>
    problem?.field === field ? problemText[problem.problem] : undefined;
  const set = <K extends keyof OfferForm>(field: K, value: OfferForm[K]) => {
    setForm((f) => ({ ...f, [field]: value }));
    setProblem(null);
    setFailure(null);
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkOfferForm(form, {
      part,
      offers,
      vendors: vendors.byId,
      self: offer?.id ?? null,
    });
    setProblem(found);
    if (found) return;
    const writes = offerWrites(form, { partId: part.id, before: offer, offers });
    setBusy(true);
    setFailure(null);
    try {
      if (writes.length > 0) await sync.writeMany(writes);
      onDone();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={offer ? t`Edit offer` : t`New offer`}
      data-testid="offer-form"
    >
      <h3 className="settings__subtitle">{offer ? t`Edit offer` : t`New offer`}</h3>
      {part.site_id === null ? (
        <Field
          label={t`For`}
          htmlFor={ids.scope}
          hint={t`The price for every site, or for one site.`}
        >
          <Select
            id={ids.scope}
            value={form.site_id ?? ""}
            disabled={busy || offer !== null}
            data-testid="offer-scope-select"
            onChange={(e) => set("site_id", e.target.value === "" ? null : e.target.value)}
          >
            {scopes.map((s) => (
              <option key={s ?? ""} value={s ?? ""}>
                {scopeName(s)}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={t`Vendor`} htmlFor={ids.vendor} error={errorOf("vendor_id")}>
        <Select
          id={ids.vendor}
          value={form.vendor_id}
          disabled={busy}
          data-testid="offer-vendor-select"
          onChange={(e) => set("vendor_id", e.target.value)}
        >
          <option value="">{choices.length === 0 ? t`No vendors yet` : t`Choose…`}</option>
          {kept ? <option value={kept.id}>{kept.name}</option> : null}
          {choices.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t`Vendor's part number`}
        htmlFor={ids.no}
        optional={t`optional`}
        error={errorOf("vendor_part_no")}
      >
        <Input
          id={ids.no}
          value={form.vendor_part_no}
          maxLength={VENDOR_PART_NO_MAX}
          disabled={busy}
          data-testid="offer-number"
          onChange={(e) => set("vendor_part_no", e.target.value)}
        />
      </Field>
      <Field
        label={t`Unit price`}
        htmlFor={ids.price}
        optional={t`optional`}
        error={errorOf("unit_price")}
      >
        <Input
          id={ids.price}
          inputMode="decimal"
          value={form.unit_price}
          disabled={busy}
          data-testid="offer-price-input"
          onChange={(e) => set("unit_price", e.target.value)}
        />
      </Field>
      <Field
        label={t`Lead time, days`}
        htmlFor={ids.lead}
        optional={t`optional`}
        error={errorOf("lead_time_days")}
      >
        <Input
          id={ids.lead}
          inputMode="numeric"
          value={form.lead_time_days}
          disabled={busy}
          data-testid="offer-lead-input"
          onChange={(e) => set("lead_time_days", e.target.value)}
        />
      </Field>
      <Field
        label={t`Minimum order`}
        htmlFor={ids.moq}
        optional={t`optional`}
        hint={part.unit}
        error={errorOf("min_order_qty")}
      >
        <Input
          id={ids.moq}
          inputMode="decimal"
          value={form.min_order_qty}
          disabled={busy}
          data-testid="offer-moq-input"
          onChange={(e) => set("min_order_qty", e.target.value)}
        />
      </Field>
      <label className="settings__check">
        <input
          type="checkbox"
          checked={form.preferred}
          disabled={busy}
          data-testid="offer-preferred-input"
          onChange={(e) => set("preferred", e.target.checked)}
        />
        <Trans>Preferred: the Reorder line orders from this vendor</Trans>
      </label>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`} error={errorOf("note")}>
        <Textarea
          id={ids.note}
          rows={2}
          value={form.note}
          maxLength={VENDOR_PART_NOTE_MAX}
          disabled={busy}
          data-testid="offer-note"
          onChange={(e) => set("note", e.target.value)}
        />
      </Field>
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="offer-save">
          {offer ? t`Save offer` : t`Add offer`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
