// `/components/new` (technician and up) and `/components/:id/edit` (manager and up), contracts
// §37: serial and name required, the site when the person writes on several, the catalog part
// when the parts are in the replica (contracts §35), manufacturer, model, a note. A new component
// is one `component_instance` create as a spare through `useSync().write`; an edit writes one
// update with only the changed fields (patches, never whole forms). Where it is installed is not
// edited here — that moves through Install, Replace and Remove on the position.

import "./components.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { COMPONENT_NOTE_MAX, COMPONENT_SERIAL_MAX } from "@lkup/schema";
import { Button, EmptyState, Field, Input, PageHeader, Select, Textarea } from "@lkup/ui";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { changedFields, toSiteRow, useAssetData } from "../lib/assets.tsx";
import {
  type ComponentRow,
  mayAddComponents,
  mayEditComponent,
  mayWriteComponents,
  serialTaken,
} from "../lib/components.ts";
import { useComponents } from "../lib/components.tsx";
import { assetChain } from "../shell/asset-crumbs.ts";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";
import { fieldString, useActor, useLive } from "../sync/replica.ts";

interface Values {
  serial: string;
  name: string;
  site_id: string;
  part_id: string;
  manufacturer: string;
  model: string;
  note: string;
}

type Stored = Record<keyof Values, string | null>;

/** The form's values as the columns store them: empty text is null, text is trimmed. */
export function storedComponentValues(v: Values): Stored {
  const text = (s: string) => (s.trim() === "" ? null : s.trim());
  return {
    serial: v.serial.trim(),
    name: v.name.trim(),
    site_id: v.site_id,
    part_id: v.part_id || null,
    manufacturer: text(v.manufacturer),
    model: text(v.model),
    note: text(v.note),
  };
}

function valuesOf(c: ComponentRow): Values {
  return {
    serial: c.serial,
    name: c.name,
    site_id: c.site_id,
    part_id: c.part_id ?? "",
    manufacturer: c.manufacturer ?? "",
    model: c.model ?? "",
    note: c.note ?? "",
  };
}

/** Waits for the first sync like the asset forms, then lets the right role through. */
function Gate({ allowed, children }: { allowed: boolean; children: ReactNode }) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  if (!sync.ready || (actor === null && sync.state.lastSyncAt === null && !sync.state.lastError)) {
    return (
      <p className="shell-note ui-muted" aria-live="polite">
        <Trans>Waiting for the first sync…</Trans>
      </p>
    );
  }
  if (allowed) return children;
  return (
    <EmptyState
      title={<Trans>Technicians and up</Trans>}
      description={
        <Trans>
          Components are added by technicians and managers; their facts are edited by managers.
        </Trans>
      }
      action={
        <Link to="/assets" className="ui-btn ui-btn--secondary">
          {t`Back to assets`}
        </Link>
      }
    />
  );
}

export function ComponentFormPage() {
  const { t } = useLingui();
  const { id } = useParams();
  const actor = useActor();
  const components = useComponents();
  const editing = id !== undefined;
  const current = editing ? components.find((c) => c.id === id && !c.deleted) : undefined;
  const allowed = editing
    ? current !== undefined && mayEditComponent(actor, current)
    : mayAddComponents(actor);

  if (editing && !current) {
    return (
      <Gate allowed={mayAddComponents(actor)}>
        <PageHeader title={t`Edit component`} />
        <EmptyState
          title={<Trans>Component not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
          action={
            <Link to="/assets" className="ui-btn ui-btn--secondary">
              {t`Back to assets`}
            </Link>
          }
        />
      </Gate>
    );
  }
  return (
    <Gate allowed={allowed}>
      <ComponentForm key={id ?? "new"} current={current} components={components} />
    </Gate>
  );
}

function ComponentForm({
  current,
  components,
}: {
  current: ComponentRow | undefined;
  components: readonly ComponentRow[];
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const navigate = useNavigate();
  const places = useAssetData();
  // Contracts §182.2: the edit form leads up to the component, as its page does (Assets › where it
  // stands › the component); a new component leads up to Assets, the route's own parent.
  const position = current?.position_id ? places.assetById.get(current.position_id) : undefined;
  useCrumbs(
    current
      ? [
          ...(position
            ? assetChain(position, places.assetById, places.locationById, t`Assets`)
            : [{ label: t`Assets`, to: "/assets" }]),
          { label: current.name, to: `/components/${current.id}` },
        ]
      : null,
  );
  const siteStates = useLive("site");
  const parts = useLive("part");
  const sites = useMemo(
    () =>
      siteStates
        .filter((s) => mayWriteComponents(actor, s.entity_id))
        .map(toSiteRow)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [siteStates, actor],
  );
  const initial: Values = current
    ? valuesOf(current)
    : {
        serial: "",
        name: "",
        site_id: sites[0]?.id ?? "",
        part_id: "",
        manufacturer: "",
        model: "",
        note: "",
      };
  const [v, setV] = useState<Values>(initial);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof Values, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = {
    serial: useId(),
    name: useId(),
    site: useId(),
    part: useId(),
    manufacturer: useId(),
    model: useId(),
    note: useId(),
  };
  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setV((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
  };

  function validate(stored: Stored): boolean {
    const errors: Partial<Record<keyof Values, string>> = {};
    if (!stored.serial) errors.serial = t`Enter the serial number.`;
    else if (stored.serial.length > COMPONENT_SERIAL_MAX)
      errors.serial = t`At most ${COMPONENT_SERIAL_MAX} characters.`;
    else {
      const taken = serialTaken(
        components,
        stored.site_id ?? "",
        stored.serial,
        current?.id ?? null,
      );
      if (taken) {
        const other = taken.name;
        errors.serial = t`${other} already has this serial on this site.`;
      }
    }
    if (!stored.name) errors.name = t`The name cannot be empty.`;
    else if (stored.name.length > 200) errors.name = t`At most 200 characters.`;
    for (const key of ["manufacturer", "model"] as const) {
      if ((stored[key]?.length ?? 0) > 200) errors[key] = t`At most 200 characters.`;
    }
    if (!current && !sites.some((s) => s.id === stored.site_id)) errors.site_id = t`Choose a site.`;
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const stored = storedComponentValues(v);
    if (!validate(stored)) return;
    setBusy(true);
    setError(null);
    try {
      if (current) {
        const patch = changedFields(storedComponentValues(initial), stored);
        delete patch.site_id;
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "component_instance",
            entity_id: current.id,
            kind: "update",
            payload: patch,
          });
        }
        navigate(`/components/${current.id}`);
      } else {
        const payload: Record<string, string> = { status: "spare" };
        for (const [key, value] of Object.entries(stored)) if (value !== null) payload[key] = value;
        const op = await sync.write({ entity: "component_instance", kind: "create", payload });
        navigate(`/components/${op.entity_id}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  if (!current && sites.length === 0) {
    return (
      <EmptyState
        title={<Trans>No site to add components to</Trans>}
        description={<Trans>You need the technician role on a site to add components there.</Trans>}
      />
    );
  }

  const title = current ? t`Edit component` : t`New component`;
  const back = current ? `/components/${current.id}` : "/assets";
  return (
    <>
      <PageHeader
        title={title}
        label={current ? <span className="ui-mono">{current.serial}</span> : undefined}
      />
      <form
        className="settings__form asset-form"
        onSubmit={(e) => void onSubmit(e)}
        noValidate
        aria-label={title}
        data-testid="component-form"
      >
        <Field label={t`Serial number`} htmlFor={ids.serial} error={fieldErrors.serial}>
          <Input
            id={ids.serial}
            value={v.serial}
            onChange={(e) => set("serial", e.target.value)}
            maxLength={COMPONENT_SERIAL_MAX}
            className="ui-mono"
            autoCorrect="off"
            spellCheck={false}
            invalid={Boolean(fieldErrors.serial)}
            autoFocus={!current}
          />
        </Field>
        <Field label={t`Name`} htmlFor={ids.name} error={fieldErrors.name}>
          <Input
            id={ids.name}
            value={v.name}
            onChange={(e) => set("name", e.target.value)}
            maxLength={200}
            placeholder={t`Motor 2.2 kW`}
            invalid={Boolean(fieldErrors.name)}
          />
        </Field>
        {!current && sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site} error={fieldErrors.site_id}>
            <Select
              id={ids.site}
              value={v.site_id}
              onChange={(e) => set("site_id", e.target.value)}
            >
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {parts.length > 0 ? (
          <Field label={t`Part`} htmlFor={ids.part} optional={t`optional`}>
            <Select
              id={ids.part}
              value={v.part_id}
              onChange={(e) => set("part_id", e.target.value)}
            >
              <option value="">{t`No catalog part`}</option>
              {parts.map((p) => (
                <option key={p.entity_id} value={p.entity_id}>
                  {[fieldString(p, "code"), fieldString(p, "name")].filter(Boolean).join(" · ")}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label={t`Manufacturer`}
          htmlFor={ids.manufacturer}
          optional={t`optional`}
          error={fieldErrors.manufacturer}
        >
          <Input
            id={ids.manufacturer}
            value={v.manufacturer}
            onChange={(e) => set("manufacturer", e.target.value)}
            maxLength={200}
          />
        </Field>
        <Field
          label={t`Model`}
          htmlFor={ids.model}
          optional={t`optional`}
          error={fieldErrors.model}
        >
          <Input
            id={ids.model}
            value={v.model}
            onChange={(e) => set("model", e.target.value)}
            maxLength={200}
          />
        </Field>
        <Field label={t`Note`} htmlFor={ids.note} optional={t`optional`}>
          <Textarea
            id={ids.note}
            rows={2}
            value={v.note}
            maxLength={COMPONENT_NOTE_MAX}
            placeholder={t`Where it is kept, its condition`}
            onChange={(e) => set("note", e.target.value)}
          />
        </Field>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {current ? <Trans>Save</Trans> : <Trans>Add component</Trans>}
          </Button>
          <Link to={back} className="ui-btn ui-btn--secondary">
            {t`Cancel`}
          </Link>
          {error ? (
            <span className="ui-field__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </span>
          ) : null}
        </div>
      </form>
    </>
  );
}
