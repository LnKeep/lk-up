// `/locations/new` and `/locations/:id/edit` (plan 4.2; contracts §21), manager and up: name,
// code, parent location, site. A new location is one `location` create; an edit writes only the
// changed fields. `?parent=` preselects the parent.

import "./assets.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, EmptyState, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { codeKey } from "../lib/asset-qr.ts";
import {
  descendantsOf,
  formatPath,
  type LocationRow,
  locationPath,
  wouldCycle,
} from "../lib/asset-tree.ts";
import {
  type AssetData,
  changedFields,
  ManagerGate,
  useAssetData,
  useWritableSites,
} from "../lib/assets.tsx";
import { useCrumbs } from "../shell/crumbs.tsx";
import { useSync } from "../sync/context.tsx";

interface LocationFormValues {
  name: string;
  code: string;
  parent_id: string;
  site_id: string;
}

function stored(v: LocationFormValues) {
  return {
    name: v.name.trim(),
    code: v.code.trim() === "" ? null : v.code.trim(),
    parent_id: v.parent_id || null,
    site_id: v.site_id,
  };
}

export function LocationFormPage() {
  return (
    <ManagerGate>
      <LocationFormScreen />
    </ManagerGate>
  );
}

function LocationFormScreen() {
  const { t } = useLingui();
  const { id } = useParams();
  const [params] = useSearchParams();
  const data = useAssetData();
  const sites = useWritableSites();
  const editing = id !== undefined;
  const current = editing ? data.locationById.get(id) : undefined;
  if (editing && !current) {
    return (
      <>
        <PageHeader title={t`Edit location`} />
        <EmptyState
          title={<Trans>Location not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
          action={
            <Link to="/assets" className="ui-btn ui-btn--secondary">
              {t`Back to assets`}
            </Link>
          }
        />
      </>
    );
  }
  if (sites.length === 0) {
    return (
      <EmptyState
        title={<Trans>No site to add locations to</Trans>}
        description={<Trans>You need the manager role on a site to add locations there.</Trans>}
      />
    );
  }
  const parent = data.locationById.get(params.get("parent") ?? "");
  const siteId =
    current?.site_id ??
    (parent && sites.some((s) => s.id === parent.site_id) ? parent.site_id : sites[0]?.id) ??
    "";
  const initial: LocationFormValues = current
    ? {
        name: current.name,
        code: current.code ?? "",
        parent_id: current.parent_id ?? "",
        site_id: current.site_id,
      }
    : {
        name: "",
        code: "",
        parent_id: parent && parent.site_id === siteId ? parent.id : "",
        site_id: siteId,
      };
  return <LocationForm key={id ?? "new"} current={current} initial={initial} data={data} />;
}

function LocationForm({
  current,
  initial,
  data,
}: {
  current: LocationRow | undefined;
  initial: LocationFormValues;
  data: AssetData;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const sites = useWritableSites();
  const [v, setV] = useState(initial);
  const [errors, setErrors] = useState<Partial<Record<keyof LocationFormValues, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = { name: useId(), code: useId(), parent: useId(), site: useId() };
  // Contracts §182.2: the edit form leads up to the location (Assets › the places above › it); a new
  // location leads up to Assets, the route's own parent.
  useCrumbs(
    current
      ? [
          { label: t`Assets`, to: "/assets" },
          ...locationPath(current.id, data.locationById).map((p) => ({
            label: p.name,
            to: `/locations/${p.id}`,
          })),
        ]
      : null,
  );

  const set = <K extends keyof LocationFormValues>(key: K, value: LocationFormValues[K]) => {
    setV((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => ({ ...prev, [key]: undefined }));
  };

  const excluded = useMemo(() => {
    if (!current) return new Set<string>();
    const out = descendantsOf(current.id, data.locations);
    out.add(current.id);
    return out;
  }, [current, data.locations]);
  const parentOptions = data.locations
    .filter((l) => l.site_id === v.site_id && !excluded.has(l.id))
    .map((l) => ({ id: l.id, path: formatPath(locationPath(l.id, data.locationById)) }))
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const next = stored(v);
    const found: Partial<Record<keyof LocationFormValues, string>> = {};
    if (!next.name) found.name = t`The name cannot be empty.`;
    else if (next.name.length > 200) found.name = t`At most 200 characters.`;
    if (next.code) {
      if (next.code.length > 64) found.code = t`At most 64 characters.`;
      const taken = data.allLocations.find(
        (l) =>
          l.id !== current?.id &&
          l.site_id === next.site_id &&
          l.code !== null &&
          codeKey(l.code) === codeKey(next.code ?? ""),
      );
      if (taken) {
        const other = taken.name;
        found.code = t`${other} already has this code on this site.`;
      }
    }
    if (current && next.parent_id && wouldCycle(current.id, next.parent_id, data.locationById)) {
      found.parent_id = t`A location cannot sit inside itself or one of its sub-locations.`;
    }
    if (!sites.some((s) => s.id === next.site_id)) found.site_id = t`Choose a site.`;
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      if (current) {
        const patch = changedFields(stored(initial), next);
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "location",
            entity_id: current.id,
            kind: "update",
            payload: patch,
          });
        }
        navigate(`/locations/${current.id}`);
      } else {
        const payload: Record<string, string> = {};
        for (const [key, value] of Object.entries(next)) if (value !== null) payload[key] = value;
        const op = await sync.write({ entity: "location", kind: "create", payload });
        navigate(`/locations/${op.entity_id}`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const title = current ? t`Edit location` : t`New location`;
  const back = current ? `/locations/${current.id}` : "/assets";
  return (
    <>
      <PageHeader title={title} />
      <form
        className="settings__form asset-form"
        onSubmit={onSubmit}
        noValidate
        aria-label={title}
        data-testid="location-form"
      >
        <Field label={t`Name`} htmlFor={ids.name} error={errors.name}>
          <Input
            id={ids.name}
            value={v.name}
            onChange={(e) => set("name", e.target.value)}
            maxLength={200}
            invalid={Boolean(errors.name)}
            autoFocus={!current}
          />
        </Field>
        <Field label={t`Code`} htmlFor={ids.code} optional={t`optional`} error={errors.code}>
          <Input
            id={ids.code}
            value={v.code}
            onChange={(e) => set("code", e.target.value)}
            maxLength={64}
            className="ui-mono"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            invalid={Boolean(errors.code)}
          />
        </Field>
        {sites.length > 1 ? (
          <Field label={t`Site`} htmlFor={ids.site} error={errors.site_id}>
            <Select
              id={ids.site}
              value={v.site_id}
              onChange={(e) => {
                const site = e.target.value;
                setV((prev) => ({
                  ...prev,
                  site_id: site,
                  parent_id:
                    data.locationById.get(prev.parent_id)?.site_id === site ? prev.parent_id : "",
                }));
              }}
            >
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label={t`Inside`}
          htmlFor={ids.parent}
          optional={t`optional`}
          error={errors.parent_id}
        >
          <Select
            id={ids.parent}
            value={v.parent_id}
            onChange={(e) => set("parent_id", e.target.value)}
            invalid={Boolean(errors.parent_id)}
          >
            <option value="">{t`Top level of the site`}</option>
            {parentOptions.map((l) => (
              <option key={l.id} value={l.id}>
                {l.path}
              </option>
            ))}
          </Select>
        </Field>
        <div className="settings__form-actions">
          <Button type="submit" variant="primary" disabled={busy}>
            {current ? <Trans>Save</Trans> : <Trans>Add location</Trans>}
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
