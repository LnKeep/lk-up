// The vendor page's **Price list** and **Documents** (plan 6.1 П3; contracts §101.4, §101.6).
// The price list: the vendor's live offers — the part (code · name) linked, its scope, the
// vendor's number, price, lead time, minimum order, Preferred. The documents: each live document
// with its kind, title, state on the reader's day («Valid until …», amber «Expires in N days» in the
// last 30, red «Expired on …», «Does not expire»), its files (image or PDF, `attachment_link`), and
// for managers Add a document / Edit / Add a file / Remove. Every change is one op through the sync
// queue, offline too; a file uploads when the device is online.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  VENDOR_DOCUMENT_KINDS,
  VENDOR_DOCUMENT_TITLE_MAX,
  VENDOR_PART_NOTE_MAX,
  type VendorDocumentKind,
  vendorDocState,
} from "@lkup/schema";
import { Button, Dialog, Field, Input, Select, StatusBadge, Textarea } from "@lkup/ui";
import { type ChangeEvent, type FormEvent, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { BlobTooLargeError, useAttach, useBlobSrc } from "../lib/blobs.ts";
import { formatQty, formatUnitPrice, useCurrency } from "../lib/parts.tsx";
import { formatCalendarDate, todayIn } from "../lib/skills.ts";
import {
  checkVendorDocForm,
  mayWriteVendorDoc,
  useVendorDocFiles,
  useVendorDocuments,
  type VendorDocForm,
  type VendorDocProblem,
  type VendorDocRow,
  vendorDocForm,
  vendorDocWrite,
} from "../lib/vendor-docs.ts";
import { useVendorParts } from "../lib/vendor-parts.ts";
import type { VendorRow } from "../lib/vendors.ts";
import { useSiteNames } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys } from "../sync/replica.ts";
import "./vendor-offers.css";

/** The words of each document kind. */
export function useVendorDocKindLabels(): Record<VendorDocumentKind, string> {
  const { t } = useLingui();
  return {
    insurance: t`Certificate of insurance`,
    license: t`Licence`,
    certificate: t`Certificate`,
    tax_form: t`Tax form`,
    contract: t`Contract`,
    other: t`Other document`,
  };
}

/** The vendor's price list (contracts §101.4). */
export function VendorPriceList({ vendor }: { vendor: VendorRow }) {
  const { t, i18n } = useLingui();
  const currency = useCurrency();
  const offers = useVendorParts();
  const parts = useLive("part");
  const siteNames = useSiteNames();
  const partById = useMemo(() => new Map(parts.map((p) => [p.entity_id, p])), [parts]);
  const mine = useMemo(
    () =>
      offers
        .filter((o) => o.vendor_id === vendor.id && !o.deleted && partById.has(o.part_id))
        .sort((a, b) => {
          const code = (id: string) =>
            fieldString(partById.get(id), "code") ?? fieldString(partById.get(id), "name") ?? "";
          return code(a.part_id).localeCompare(code(b.part_id)) || a.id.localeCompare(b.id);
        }),
    [offers, vendor.id, partById],
  );
  const count = mine.length;
  return (
    <section className="wo__section" aria-labelledby="vendor-prices" data-testid="vendor-prices">
      <h2 id="vendor-prices" className="wo__section-title">
        <Trans>Price list</Trans> <span className="ui-muted ui-mono">{count}</span>
      </h2>
      {count === 0 ? (
        <p className="ui-muted">
          <Trans>No prices yet. Add an offer on a part's page, or import vendor-parts.csv.</Trans>
        </p>
      ) : (
        <ul className="offers">
          {mine.map((o) => {
            const p = partById.get(o.part_id);
            const code = fieldString(p, "code");
            const name = fieldString(p, "name") ?? "";
            const unit = fieldString(p, "unit") ?? "pc";
            const lead = o.lead_time_days;
            const moq =
              o.min_order_qty === null ? null : formatQty(o.min_order_qty, unit, i18n.locale);
            return (
              <li key={o.id} className="offers__item" data-testid="vendor-price" data-offer={o.id}>
                <span className="offers__head">
                  <Link to={`/parts/${o.part_id}`}>{code ? `${code} · ${name}` : name}</Link>
                  {fieldString(p, "site_id") === null ? (
                    <StatusBadge>
                      {o.site_id === null
                        ? t`All sites`
                        : (siteNames.get(o.site_id) ?? t`Another site`)}
                    </StatusBadge>
                  ) : null}
                  {o.preferred ? (
                    <StatusBadge tone="run">
                      <Trans>Preferred</Trans>
                    </StatusBadge>
                  ) : null}
                </span>
                <span className="offers__facts">
                  {[
                    o.vendor_part_no,
                    o.unit_price === null
                      ? null
                      : formatUnitPrice(o.unit_price, i18n.locale, currency),
                  ]
                    .filter((x): x is string => x !== null)
                    .join(" · ")}
                  {lead !== null ? (
                    <>
                      {o.vendor_part_no || o.unit_price !== null ? " · " : ""}
                      <Plural value={lead} one="# day" other="# days" />
                    </>
                  ) : null}
                  {moq ? ` · ${t`min. order ${moq}`}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** «Valid until …», «Expires in N days», «Expired on …», «Does not expire». */
function DocState({ validUntil, today }: { validUntil: string | null; today: string }) {
  const { t, i18n } = useLingui();
  const s = vendorDocState(validUntil, today);
  const date = validUntil ? formatCalendarDate(validUntil, i18n.locale) : "";
  if (s.state === "open")
    return (
      <StatusBadge tone="run" data-testid="vendor-doc-state" data-state="open">
        {t`Does not expire`}
      </StatusBadge>
    );
  if (s.state === "expired")
    return (
      <StatusBadge tone="stop" data-testid="vendor-doc-state" data-state="expired">
        {t`Expired on ${date}`}
      </StatusBadge>
    );
  if (s.state === "expiring")
    return (
      <StatusBadge tone="warn" data-testid="vendor-doc-state" data-state="expiring">
        {s.days === 0 ? (
          t`Expires today`
        ) : (
          <Plural value={s.days ?? 0} one="Expires in # day" other="Expires in # days" />
        )}
      </StatusBadge>
    );
  return (
    <StatusBadge tone="run" data-testid="vendor-doc-state" data-state="valid">
      {t`Valid until ${date}`}
    </StatusBadge>
  );
}

function DocFile({ sha, n }: { sha: string; n: number }) {
  const { t } = useLingui();
  const src = useBlobSrc(sha);
  const label = t`File ${n}`;
  return src ? (
    <a href={src} target="_blank" rel="noreferrer" data-testid="vendor-doc-file">
      {label}
    </a>
  ) : (
    <span className="ui-muted" data-testid="vendor-doc-file">
      {t`${label} (uploads when online)`}
    </span>
  );
}

/** The vendor's documents with an expiry (contracts §101.6). */
export function VendorDocuments({ vendor }: { vendor: VendorRow }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const all = useVendorDocuments();
  const files = useVendorDocFiles();
  const pending = usePendingKeys();
  const attach = useAttach();
  const kinds = useVendorDocKindLabels();
  const today = todayIn(null);
  const may = mayWriteVendorDoc(actor, vendor.site_id) && !vendor.deleted;
  const [editing, setEditing] = useState<VendorDocRow | "new" | null>(null);
  const [removing, setRemoving] = useState<VendorDocRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileFor = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileId = useId();
  const docs = useMemo(
    () =>
      all
        .filter((d) => d.vendor_id === vendor.id && !d.deleted)
        .sort(
          (a, b) =>
            a.kind.localeCompare(b.kind) ||
            (b.valid_until ?? "9999-12-31").localeCompare(a.valid_until ?? "9999-12-31"),
        ),
    [all, vendor.id],
  );

  async function remove(doc: VendorDocRow): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "vendor_document",
        entity_id: doc.id,
        kind: "delete",
        payload: {},
      });
      setRemoving(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = "";
    const docId = fileFor.current;
    if (!file || !docId) return;
    setBusy(true);
    setError(null);
    try {
      await attach({
        entity: "vendor_document",
        entity_id: docId,
        kind: file.type.startsWith("image/") ? "photo" : "document",
        file,
      });
    } catch (e) {
      setError(
        e instanceof BlobTooLargeError ? e.message : e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  const removingTitle = removing?.title ?? "";
  return (
    <section className="wo__section" aria-labelledby="vendor-docs" data-testid="vendor-documents">
      <h2 id="vendor-docs" className="wo__section-title">
        <Trans>Documents</Trans> <span className="ui-muted ui-mono">{docs.length}</span>
      </h2>
      {docs.length === 0 ? (
        <p className="ui-muted" data-testid="vendor-docs-empty">
          <Trans>No documents yet: a certificate of insurance, a licence, a tax form…</Trans>
        </p>
      ) : (
        <ul className="offers">
          {docs.map((d) => {
            const own = files.get(d.id) ?? [];
            return (
              <li key={d.id} className="offers__item" data-testid="vendor-doc" data-doc={d.id}>
                <span className="offers__head">
                  <span data-testid="vendor-doc-title">{d.title}</span>
                  <DocState validUntil={d.valid_until} today={today} />
                  {pending.has(`vendor_document/${d.id}`) ? (
                    <span className="ui-muted">{t`Not synced yet`}</span>
                  ) : null}
                </span>
                <span className="offers__facts ui-muted">{kinds[d.kind]}</span>
                {d.note ? <span className="offers__facts">{d.note}</span> : null}
                {own.length > 0 ? (
                  <span className="offers__actions">
                    {own.map((f, i) => (
                      <DocFile key={f.id} sha={f.sha} n={i + 1} />
                    ))}
                  </span>
                ) : null}
                {may ? (
                  <span className="offers__actions">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      data-testid="vendor-doc-edit"
                      onClick={() => setEditing(d)}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy}
                      data-testid="vendor-doc-add-file"
                      onClick={() => {
                        fileFor.current = d.id;
                        fileInput.current?.click();
                      }}
                    >
                      <Trans>Add a file</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      data-testid="vendor-doc-remove"
                      onClick={() => setRemoving(d)}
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
      {may ? (
        <input
          ref={fileInput}
          id={fileId}
          type="file"
          accept="image/*,application/pdf"
          className="ui-visually-hidden"
          onChange={(e) => void onFile(e)}
          disabled={busy}
          data-testid="vendor-doc-file-input"
        />
      ) : null}
      {may && editing === null ? (
        <p className="settings__form-actions">
          <Button data-testid="vendor-doc-new" disabled={busy} onClick={() => setEditing("new")}>
            <Trans>Add a document</Trans>
          </Button>
        </p>
      ) : null}
      {may && editing !== null ? (
        <VendorDocFormPanel
          key={editing === "new" ? "new" : editing.id}
          vendor={vendor}
          doc={editing === "new" ? null : editing}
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
          title={t`Remove “${removingTitle}”?`}
          onClose={() => setRemoving(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="vendor-doc-remove-dialog"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove(removing)}>
                <Trans>Remove</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRemoving(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>Nobody is reminded about it any more.</Trans>
          </p>
        </Dialog>
      ) : null}
    </section>
  );
}

function VendorDocFormPanel({
  vendor,
  doc,
  onDone,
}: {
  vendor: VendorRow;
  doc: VendorDocRow | null;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const kinds = useVendorDocKindLabels();
  const ids = { kind: useId(), title: useId(), until: useId(), note: useId() };
  const [form, setForm] = useState<VendorDocForm>(() => vendorDocForm(doc, kinds.insurance));
  const [problem, setProblem] = useState<{
    field: keyof VendorDocForm;
    problem: VendorDocProblem;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const problemText: Record<VendorDocProblem, string> = {
    title: t`Give the document a title.`,
    date: t`Enter the last valid day as a date.`,
    long: t`This is too long.`,
  };
  const errorOf = (field: keyof VendorDocForm) =>
    problem?.field === field ? problemText[problem.problem] : undefined;
  const set = <K extends keyof VendorDocForm>(field: K, value: VendorDocForm[K]) => {
    setForm((f) => ({ ...f, [field]: value }));
    setProblem(null);
    setFailure(null);
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkVendorDocForm(form);
    setProblem(found);
    if (found) return;
    const write = vendorDocWrite(form, vendor, doc);
    setBusy(true);
    setFailure(null);
    try {
      if (write) await sync.write(write);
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
      aria-label={doc ? t`Edit document` : t`New document`}
      data-testid="vendor-doc-form"
    >
      <h3 className="settings__subtitle">{doc ? t`Edit document` : t`New document`}</h3>
      <Field label={t`Kind`} htmlFor={ids.kind}>
        <Select
          id={ids.kind}
          value={form.kind}
          disabled={busy}
          data-testid="vendor-doc-kind"
          onChange={(e) => {
            const kind = e.target.value as VendorDocumentKind;
            // a title still the previous kind's name follows the kind
            const follows = form.title.trim() === "" || form.title === kinds[form.kind];
            setForm((f) => ({ ...f, kind, title: follows ? kinds[kind] : f.title }));
            setProblem(null);
          }}
        >
          {VENDOR_DOCUMENT_KINDS.map((k) => (
            <option key={k} value={k}>
              {kinds[k]}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Title`} htmlFor={ids.title} error={errorOf("title")}>
        <Input
          id={ids.title}
          value={form.title}
          maxLength={VENDOR_DOCUMENT_TITLE_MAX}
          disabled={busy}
          data-testid="vendor-doc-title-input"
          onChange={(e) => set("title", e.target.value)}
        />
      </Field>
      <Field
        label={t`Valid until`}
        htmlFor={ids.until}
        optional={t`optional`}
        hint={t`The last day it is valid. Empty: it does not expire.`}
        error={errorOf("valid_until")}
      >
        <Input
          id={ids.until}
          type="date"
          value={form.valid_until}
          disabled={busy}
          data-testid="vendor-doc-until"
          onChange={(e) => set("valid_until", e.target.value)}
        />
      </Field>
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`} error={errorOf("note")}>
        <Textarea
          id={ids.note}
          rows={2}
          value={form.note}
          maxLength={VENDOR_PART_NOTE_MAX}
          disabled={busy}
          placeholder={t`e.g. policy number, insurer, coverage`}
          data-testid="vendor-doc-note"
          onChange={(e) => set("note", e.target.value)}
        />
      </Field>
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="vendor-doc-save">
          {doc ? t`Save document` : t`Add document`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
