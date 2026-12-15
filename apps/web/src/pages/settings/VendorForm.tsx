// The vendor form (contracts §84.1): name, scope (a site of the person's where they are manager,
// or the whole organization), contact person, phone, email, website and a note. A create is one
// `vendor` op; an edit sends only the changed fields (`vendorPatch`). The name check repeats the
// authority's `vendor_name_taken`. Contracts §101.6: a scope change carries the vendor's documents
// in the same `writeMany` (`vendorScopeWrites`), so they stay in the vendor's scope.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  VENDOR_CONTACT_MAX,
  VENDOR_EMAIL_MAX,
  VENDOR_NAME_MAX,
  VENDOR_NOTE_MAX,
  VENDOR_PHONE_MAX,
  VENDOR_WEBSITE_MAX,
} from "@lkup/schema";
import { Button, Field, Input, Select, Textarea } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { useVendorDocuments, vendorScopeWrites } from "../../lib/vendor-docs.ts";
import {
  checkVendorForm,
  type VendorForm as Form,
  type VendorFormProblem,
  type VendorRow,
  vendorForm,
  vendorPatch,
} from "../../lib/vendors.ts";
import { useSync } from "../../sync/context.tsx";

const ORG = "org";

export function VendorForm({
  vendor,
  scopes,
  vendors,
  scopeName,
  onDone,
}: {
  /** The vendor being edited; null for a new one. */
  vendor: VendorRow | null;
  /** Where this person may keep a vendor: null = the whole organization, else a site id. */
  scopes: ReadonlyArray<string | null>;
  vendors: readonly VendorRow[];
  scopeName: (siteId: string | null) => string;
  onDone: (id: string | null) => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const documents = useVendorDocuments();
  const ids = {
    name: useId(),
    scope: useId(),
    contact: useId(),
    phone: useId(),
    email: useId(),
    website: useId(),
    note: useId(),
  };
  const firstScope = scopes.includes(null) ? null : (scopes[0] ?? null);
  const [form, setForm] = useState<Form>(() => vendorForm(vendor, firstScope));
  const [problem, setProblem] = useState<{ field: keyof Form; problem: VendorFormProblem } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const scopeOptions =
    vendor && !scopes.includes(vendor.site_id) ? [vendor.site_id, ...scopes] : scopes;

  const problemText: Record<VendorFormProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${VENDOR_NAME_MAX} characters.`,
    taken: t`There is already a vendor with this name here.`,
    email: t`Enter an email address like service@example.com.`,
    long: t`This is too long.`,
  };
  const errorOf = (field: keyof Form) =>
    problem?.field === field ? problemText[problem.problem] : undefined;

  const set = (field: keyof Form, value: string | null) => {
    setForm((f) => ({ ...f, [field]: value }));
    setProblem(null);
    setFailure(null);
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const found = checkVendorForm(form, vendors, vendor?.id ?? null);
    setProblem(found);
    if (found) return;
    const payload = vendorPatch(form, vendor);
    setBusy(true);
    setFailure(null);
    try {
      if (vendor === null) {
        const op = await sync.write({ entity: "vendor", kind: "create", payload });
        onDone(op.entity_id);
        return;
      }
      if (Object.keys(payload).length > 0) {
        const docs =
          "site_id" in payload
            ? vendorScopeWrites(vendor.id, (payload.site_id as string | null) ?? null, documents)
            : [];
        const write = { entity: "vendor", entity_id: vendor.id, kind: "update" as const, payload };
        if (docs.length === 0) await sync.write(write);
        else await sync.writeMany([write, ...docs]);
      }
      onDone(vendor.id);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const text = (
    field: "contact" | "phone" | "email" | "website",
    label: string,
    max: number,
    extra: { type?: string; placeholder?: string; inputMode?: "tel" | "email" | "url" } = {},
  ) => (
    <Field label={label} htmlFor={ids[field]} optional={t`optional`} error={errorOf(field)}>
      <Input
        id={ids[field]}
        value={form[field]}
        maxLength={max}
        disabled={busy}
        invalid={errorOf(field) !== undefined}
        data-testid={`vendor-${field}`}
        onChange={(e) => set(field, e.target.value)}
        {...extra}
      />
    </Field>
  );

  return (
    <form
      className="settings__form settings__panel"
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-label={vendor ? t`Edit vendor` : t`New vendor`}
      data-testid="vendor-form"
    >
      <h2 className="settings__subtitle">{vendor ? t`Edit vendor` : t`New vendor`}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={errorOf("name")}>
        <Input
          id={ids.name}
          value={form.name}
          maxLength={VENDOR_NAME_MAX}
          invalid={errorOf("name") !== undefined}
          disabled={busy}
          placeholder={t`e.g. Acme Conveyors`}
          data-testid="vendor-name"
          onChange={(e) => set("name", e.target.value)}
        />
      </Field>
      <Field
        label={t`Scope`}
        htmlFor={ids.scope}
        hint={t`A vendor of the whole organization can be picked on assets and parts of every site.`}
      >
        <Select
          id={ids.scope}
          value={form.site_id ?? ORG}
          disabled={busy}
          data-testid="vendor-scope"
          onChange={(e) => set("site_id", e.target.value === ORG ? null : e.target.value)}
        >
          {scopeOptions.map((s) => (
            <option key={s ?? ORG} value={s ?? ORG}>
              {scopeName(s)}
            </option>
          ))}
        </Select>
      </Field>
      {text("contact", t`Contact person`, VENDOR_CONTACT_MAX)}
      {text("phone", t`Phone`, VENDOR_PHONE_MAX, { type: "tel", inputMode: "tel" })}
      {text("email", t`Email`, VENDOR_EMAIL_MAX, { type: "email", inputMode: "email" })}
      {text("website", t`Website`, VENDOR_WEBSITE_MAX, {
        inputMode: "url",
        placeholder: "acme.example",
      })}
      <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`} error={errorOf("note")}>
        <Textarea
          id={ids.note}
          value={form.note}
          maxLength={VENDOR_NOTE_MAX}
          rows={3}
          disabled={busy}
          data-testid="vendor-note"
          onChange={(e) => set("note", e.target.value)}
        />
      </Field>
      {failure ? (
        <p className="ui-field__error" role="alert">
          <Trans>The vendor could not be saved: {failure}</Trans>
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="vendor-save">
          {vendor ? t`Save vendor` : t`Add vendor`}
        </Button>
        <Button disabled={busy} onClick={() => onDone(null)}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
