// Merge duplicates into this part (contracts §94.2), a manager's sheet on the kept part's page: pick
// the duplicates (a search over the other parts — the same bearing made at two sites, or twice),
// see what the merge does — the stock per site before and after (the sum never changes), the
// machines, components and site limits that move, «P-0042 becomes shared by all sites» when a
// duplicate is of another site or org-wide — and **Merge**: `planPartMerge` of @lkup/sync over the
// replica, one `writeMany` per chunk of at most 25 ops. History is never rewritten: each duplicate's
// stock moves by a pair of adjustments per storeroom and the duplicate is soft-deleted «Merged into
// P-0042». The merge needs a manager at every site it writes at; the sheet says which are missing.
// Opened with `initial` it finishes a merge (a duplicate still live, or a late movement of one).
// Contracts §109.7: the duplicates' vendor offers and what their reservations hold move as well
// (the counts line names them).

import "../pages/parts.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { type EntityState, type PartMergeBlocker, planPartMerge } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { useAssetData } from "../lib/assets.tsx";
import {
  formatQty,
  isOrgWide,
  mayWriteParts,
  OrgWideChip,
  type PartData,
  type PartRow,
  searchParts,
} from "../lib/parts.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useReplica } from "../sync/replica.ts";

const SHOWN = 8;

export function PartMergeSheet({
  part,
  data,
  initial = [],
  onDone,
}: {
  part: PartRow;
  data: PartData;
  /** Parts already merged into this one that still need ops (finishing a merge). */
  initial?: readonly string[];
  onDone: () => void;
}) {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const assets = useAssetData();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string[]>([...initial]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const partStates = useReplica("part");
  const movementStates = useReplica("inventory_movement");
  const compatStates = useReplica("part_compatibility");
  const limitStates = useReplica("part_site_limits");
  const componentStates = useReplica("component_instance");
  const templateStates = useReplica("asset_template");
  // Contracts §100.5, §109.7: storeroom limits, vendor offers and reservations move too (the
  // vendors, work orders and storerooms say which are live).
  const roomLimitStates = useReplica("part_storeroom_limits");
  const offerStates = useReplica("vendor_part");
  const vendorStates = useReplica("vendor");
  const reservationStates = useReplica("part_reservation");
  const workOrderStates = useReplica("work_order");
  const storeroomStates = useReplica("storeroom");
  const scan = useMemo(() => {
    const by: Record<string, readonly EntityState[]> = {
      part: partStates,
      inventory_movement: movementStates,
      part_compatibility: compatStates,
      part_site_limits: limitStates,
      component_instance: componentStates,
      asset_template: templateStates,
      part_storeroom_limits: roomLimitStates,
      vendor_part: offerStates,
      vendor: vendorStates,
      part_reservation: reservationStates,
      work_order: workOrderStates,
      storeroom: storeroomStates,
    };
    return (entity: string): Iterable<EntityState> => by[entity] ?? [];
  }, [
    partStates,
    movementStates,
    compatStates,
    limitStates,
    componentStates,
    templateStates,
    roomLimitStates,
    offerStates,
    vendorStates,
    reservationStates,
    workOrderStates,
    storeroomStates,
  ]);

  const byId = useMemo(() => new Map(data.allParts.map((p) => [p.id, p])), [data.allParts]);
  const labelOf = (id: string) => {
    const p = byId.get(id);
    return p ? (p.code ?? p.name) : id;
  };
  const keptLabel = part.code ?? part.name;
  const plan = useMemo(
    () =>
      picked.length === 0
        ? null
        : planPartMerge({
            keptId: part.id,
            duplicateIds: picked,
            scan,
            notes: {
              into: (kept) => t`Merged into ${kept}`,
              from: (dup) => t`Merged from ${dup}`,
            },
          }),
    [picked, part.id, scan, t],
  );
  const missing = useMemo(
    () => (plan ? plan.sites.filter((s) => !mayWriteParts(actor, s)) : []),
    [plan, actor],
  );
  const siteName = (id: string | null) =>
    id === null ? t`All sites` : (assets.siteById.get(id)?.name ?? id);

  const candidates = useMemo(() => {
    const open = data.parts.filter(
      (p) => p.id !== part.id && !p.merged_into_id && !picked.includes(p.id),
    );
    return (query.trim() === "" ? [] : searchParts(open, query)).slice(0, SHOWN);
  }, [data.parts, part.id, picked, query]);

  const blockerText = (b: PartMergeBlocker): string => {
    switch (b.code) {
      case "not_found":
        return t`${labelOf(b.part_id)} is not on this device any more.`;
      case "same_part":
        return t`A part cannot be merged into itself.`;
      case "kept_merged":
        return t`This part is merged into another one; merge into that one instead.`;
      case "merged_elsewhere":
        return t`${labelOf(b.part_id)} is already merged into another part.`;
      case "unit_mismatch": {
        const which = labelOf(b.part_id);
        return t`${which} counts in ${b.unit}, ${keptLabel} in ${b.kept_unit}: make the units the same first.`;
      }
      case "code_taken": {
        const code = b.part_code;
        return t`${keptLabel} would be shared by all sites, but another part holds the code ${code}.`;
      }
    }
  };

  async function merge(): Promise<void> {
    if (!plan || busy || plan.blockers.length > 0 || missing.length > 0) return;
    setBusy(true);
    setError(null);
    try {
      setProgress({ done: 0, of: plan.chunks.length });
      for (const [i, chunk] of plan.chunks.entries()) {
        await sync.writeMany(chunk);
        setProgress({ done: i + 1, of: plan.chunks.length });
      }
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  const ops = plan?.chunks.reduce((n, c) => n + c.length, 0) ?? 0;
  const missingNames = missing.map(siteName).join(", ");
  return (
    <section
      className="part__sheet merge"
      aria-label={t`Merge duplicates into ${keptLabel}`}
      data-testid="merge-sheet"
    >
      <h3 className="wo__sheet-title">
        <Trans>Merge duplicates into {keptLabel}</Trans>
      </h3>
      <p className="ui-muted part__note">
        <Trans>
          Their stock, machines, components and site limits move to this part; their movements stay
          in the history, and the duplicates are removed with a note where they went.
        </Trans>
      </p>
      {picked.length > 0 ? (
        <ul className="fits merge__picked" aria-label={t`Duplicates`}>
          {picked.map((id) => {
            const p = byId.get(id);
            return (
              <li key={id} className="fits__item" data-testid="merge-picked" data-part={id}>
                <span className="fits__link">
                  <span className="ui-mono fits__code">{p?.code ?? "—"}</span>
                  <span className="fits__name">{p?.name ?? id}</span>
                  {p && isOrgWide(p) ? <OrgWideChip /> : null}
                  {p?.site_id ? <span className="ui-muted">{siteName(p.site_id)}</span> : null}
                </span>
                {initial.includes(id) ? null : (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => setPicked((ids) => ids.filter((x) => x !== id))}
                  >
                    <Trans>Remove</Trans>
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {initial.length === 0 ? (
        <Field label={t`Find the duplicate`} htmlFor={searchId}>
          <Input
            id={searchId}
            value={query}
            disabled={busy}
            placeholder={t`Code, name, part number or bin`}
            onChange={(e) => setQuery(e.target.value)}
            data-testid="merge-search"
          />
        </Field>
      ) : null}
      {candidates.length > 0 ? (
        <ul className="fits">
          {candidates.map((p) => (
            <li key={p.id} className="fits__item" data-testid="merge-candidate" data-part={p.id}>
              <span className="fits__link">
                <span className="ui-mono fits__code">{p.code ?? "—"}</span>
                <span className="fits__name">{p.name}</span>
                {isOrgWide(p) ? <OrgWideChip /> : null}
                {p.site_id ? <span className="ui-muted">{siteName(p.site_id)}</span> : null}
              </span>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setPicked((ids) => [...ids, p.id]);
                  setQuery("");
                }}
              >
                <Trans context="verb: pick this part as a duplicate">Pick</Trans>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {plan ? (
        <div className="merge__preview" data-testid="merge-preview">
          {plan.blockers.map((b) => (
            <p
              key={`${b.code}-${"part_id" in b ? b.part_id : ""}`}
              className="wo__error"
              role="alert"
            >
              {blockerText(b)}
            </p>
          ))}
          {plan.blockers.length === 0 ? (
            <>
              {plan.makesShared ? (
                <p data-testid="merge-shared">
                  <Trans>
                    {keptLabel} becomes one part for all sites; each site keeps its stock.
                  </Trans>
                </p>
              ) : null}
              {plan.stock.length > 0 ? (
                <ul className="moves" aria-label={t`Stock by site`}>
                  {plan.stock.map((s) => (
                    <li
                      key={s.storeroom_id}
                      className="moves__item"
                      data-testid="merge-stock"
                      data-site={s.site_id}
                    >
                      <span className="moves__what">
                        <span className="moves__reason">{siteName(s.site_id)}</span>
                      </span>
                      <span className="moves__meta ui-mono">
                        {formatQty(s.kept, part.unit, i18n.locale)} +{" "}
                        {formatQty(s.moved, part.unit, i18n.locale)}
                      </span>
                      <span className="moves__running ui-mono" data-testid="merge-stock-after">
                        {formatQty(
                          Math.round((s.kept + s.moved) * 1e6) / 1e6,
                          part.unit,
                          i18n.locale,
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="ui-muted part__note" data-testid="merge-counts">
                <Plural
                  value={plan.counts.compatibility}
                  one="# machine row"
                  other="# machine rows"
                />
                {" · "}
                <Plural value={plan.counts.components} one="# component" other="# components" />
                {" · "}
                <Plural value={plan.counts.limits} one="# site limit" other="# site limits" />
                {" · "}
                <Plural value={plan.counts.movements} one="# movement" other="# movements" />
                {plan.counts.templates > 0 ? (
                  <>
                    {" · "}
                    <Plural
                      value={plan.counts.templates}
                      one="# asset template"
                      other="# asset templates"
                    />
                  </>
                ) : null}
                {/* Contracts §109.7: the duplicates' vendor offers and reservations move too. */}
                {plan.counts.offers > 0 ? (
                  <>
                    {" · "}
                    <Plural
                      value={plan.counts.offers}
                      one="# vendor offer"
                      other="# vendor offers"
                    />
                  </>
                ) : null}
                {plan.counts.reservations > 0 ? (
                  <>
                    {" · "}
                    <Plural
                      value={plan.counts.reservations}
                      one="# reservation"
                      other="# reservations"
                    />
                  </>
                ) : null}
              </p>
              {missing.length > 0 ? (
                <p className="wo__error" role="alert" data-testid="merge-missing">
                  <Trans>A merge needs a manager at every site it changes: {missingNames}.</Trans>
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      <div className="wo__buttons">
        <Button
          variant="primary"
          disabled={busy || !plan || plan.blockers.length > 0 || missing.length > 0 || ops === 0}
          onClick={() => void merge()}
          data-testid="merge-confirm"
        >
          {progress && busy ? (
            <Trans>
              Merging… {progress.done} of {progress.of}
            </Trans>
          ) : (
            <Plural value={picked.length} one="Merge # part" other="Merge # parts" />
          )}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          <Trans>Cancel</Trans>
        </Button>
      </div>
      {error ? (
        <p className="wo__error" role="alert">
          <Trans>The change could not be saved: {error}</Trans>
        </p>
      ) : null}
    </section>
  );
}
