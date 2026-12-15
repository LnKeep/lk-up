// The records a document is linked to (contracts §27): their names and pages, and a select of the
// assets and locations of a site (plus a preselected work order) for "Link to…" and the new
// document form. An option's value is `entity:id`.

import { useLingui } from "@lingui/react/macro";
import type { DocumentLinkEntity } from "@lkup/schema";
import { Select } from "@lkup/ui";
import { useMemo } from "react";
import { compareAssets, compareLocations } from "../lib/asset-tree.ts";
import { useAssetData } from "../lib/assets.tsx";
import { isLinkEntity, type LinkTarget } from "../lib/documents.tsx";
import { fieldString, useLive } from "../sync/replica.ts";

export function targetValue(target: LinkTarget | null): string {
  return target ? `${target.entity}:${target.id}` : "";
}

export function parseTargetValue(value: string): LinkTarget | null {
  const at = value.indexOf(":");
  if (at < 0) return null;
  const entity = value.slice(0, at);
  const id = value.slice(at + 1);
  return isLinkEntity(entity) && id !== "" ? { entity, id } : null;
}

export interface TargetInfo {
  label: string;
  href: string;
  site_id: string | null;
}

/** Name, page and site of a linked record; null when it is not on this device. */
export function useTargetInfo(): (target: LinkTarget) => TargetInfo | null {
  const { t } = useLingui();
  const data = useAssetData();
  const workOrders = useLive("work_order");
  const woById = useMemo(() => new Map(workOrders.map((w) => [w.entity_id, w])), [workOrders]);
  return (target) => {
    switch (target.entity) {
      case "asset": {
        const a = data.assetById.get(target.id);
        if (!a) return null;
        return {
          label: a.code ? `${a.code} · ${a.name}` : a.name,
          href: `/assets/${a.id}`,
          site_id: a.site_id,
        };
      }
      case "location": {
        const l = data.locationById.get(target.id);
        if (!l) return null;
        return { label: l.name, href: `/locations/${l.id}`, site_id: l.site_id };
      }
      case "work_order": {
        const w = woById.get(target.id);
        if (!w) return null;
        const number = fieldString(w, "number") ?? t`Number pending`;
        return {
          label: `${number} · ${fieldString(w, "title") ?? ""}`,
          href: `/work-orders/${w.entity_id}`,
          site_id: fieldString(w, "site_id"),
        };
      }
    }
  };
}

/** The word for the kind of record ("Asset", "Location", "Work order"). */
export function useTargetKindLabels(): Record<DocumentLinkEntity, string> {
  const { t } = useLingui();
  return { asset: t`Asset`, location: t`Location`, work_order: t`Work order` };
}

/**
 * A select of the live assets and locations of `siteId`, grouped, and `extra` (a work order the
 * form was opened from) on top. `exclude` leaves out records already linked.
 */
export function LinkTargetSelect({
  id,
  siteId,
  value,
  onChange,
  extra = null,
  exclude,
  disabled,
  noneLabel,
}: {
  id: string;
  siteId: string | null;
  value: string;
  onChange: (value: string) => void;
  extra?: LinkTarget | null;
  exclude?: ReadonlySet<string>;
  disabled?: boolean;
  noneLabel: string;
}) {
  const { t } = useLingui();
  const data = useAssetData();
  const info = useTargetInfo();
  const kinds = useTargetKindLabels();
  const keep = (target: LinkTarget) => !exclude?.has(targetValue(target));
  const assets = data.assets
    .filter((a) => a.site_id === siteId)
    .sort(compareAssets)
    .filter((a) => keep({ entity: "asset", id: a.id }));
  const locations = data.locations
    .filter((l) => l.site_id === siteId)
    .sort(compareLocations)
    .filter((l) => keep({ entity: "location", id: l.id }));
  const extraInfo = extra && extra.entity === "work_order" ? info(extra) : null;
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      <option value="">{noneLabel}</option>
      {extra && extraInfo ? (
        <option value={targetValue(extra)}>{`${kinds[extra.entity]}: ${extraInfo.label}`}</option>
      ) : null}
      {assets.length > 0 ? (
        <optgroup label={t`Assets`}>
          {assets.map((a) => (
            <option key={a.id} value={targetValue({ entity: "asset", id: a.id })}>
              {a.code ? `${a.code} · ${a.name}` : a.name}
            </option>
          ))}
        </optgroup>
      ) : null}
      {locations.length > 0 ? (
        <optgroup label={t`Locations`}>
          {locations.map((l) => (
            <option key={l.id} value={targetValue({ entity: "location", id: l.id })}>
              {l.name}
            </option>
          ))}
        </optgroup>
      ) : null}
    </Select>
  );
}
