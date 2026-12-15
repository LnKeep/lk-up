// **Create PM for N assets…** of the Assets list (contracts §79.3): the schedule form once
// (`PmForm` with `bulk`: title, interval or meter rule, procedure, team, assignee, estimate, the
// checklist), then the plan — one `pm_schedule` per asset, at its site, for its asset; a meter rule
// takes each asset's own counter of the chosen name and unit, assets without one are skipped and
// named — and Apply (`BulkDialog`, `writeMany` chunks of 25). The server's generator then makes
// their work orders as for any new schedule.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, PageHeader } from "@lkup/ui";
import { useMemo, useState } from "react";
import { type BulkPlan, planPmCreate } from "../lib/bulk.ts";
import { emptyPmForm, type PmFormValues } from "../lib/pm.ts";
import { teamFits, useTeams } from "../lib/teams.ts";
import { useActor, useLive } from "../sync/replica.ts";
import { BulkDialog } from "./BulkDialog.tsx";
import { PmForm, usePickLists } from "./PmForm.tsx";
import { useMeterReadings } from "./PmTriggerFields.tsx";

export interface BulkPmAssetPick {
  id: string;
  siteId: string;
  /** «A-0007 · Filler». */
  label: string;
}

export function BulkPmCreate({
  assets,
  onClose,
}: {
  assets: readonly BulkPmAssetPick[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const actor = useActor();
  const lists = usePickLists(actor?.site_ids ?? []);
  const teams = useTeams();
  const { meters } = useMeterReadings();
  const procedures = useLive("procedure");
  const initial = useMemo(() => emptyPmForm(), []);
  const [values, setValues] = useState<PmFormValues | null>(null);
  const formAssets = useMemo(
    () => assets.map((a) => ({ id: a.id, label: a.label, site: a.siteId })),
    [assets],
  );
  const names = useMemo(() => new Map(assets.map((a) => [a.id, a.label])), [assets]);
  const count = assets.length;
  const title = values?.title.trim() ?? "";

  const plan: BulkPlan | null = values
    ? planPmCreate(
        assets.map((a) => ({ id: a.id, siteId: a.siteId })),
        values,
        actor,
        {
          zoneOf: (site) => lists.zones.get(site) ?? "UTC",
          meters,
          isMember: (p, site) => (lists.members.get(site) ?? []).some((m) => m.id === p),
          teamFits: (id, site) => teamFits(teams, id, site),
          procedureSite: (id) => {
            const p = procedures.find((s) => s.entity_id === id);
            if (!p) return undefined;
            return typeof p.fields.site_id === "string" ? p.fields.site_id : null;
          },
        },
      )
    : null;

  return (
    <div className="pm" data-testid="bulk-pm">
      <PageHeader
        title={t`PM for ${count} assets`}
        label={t`PM`}
        essential
        description={t`One schedule for each asset, at its site. Fill the form once.`}
      />
      {/* Contracts §182.8: this view is the Assets list in another mode, not a route of its own, so
          the shell's «‹ Parent» cannot leave it; Cancel does, as on the other forms. */}
      <PmForm
        lists={lists}
        initial={initial}
        submitLabel={t`Review ${count} schedules`}
        onSubmit={async (v) => setValues(v)}
        bulk={{ assets: formAssets }}
        status={
          <Button onClick={onClose} data-testid="bulk-pm-back">
            {t`Cancel`}
          </Button>
        }
      />
      {values ? (
        <BulkDialog
          title={t`Create PM for ${count} assets`}
          plan={plan}
          nameOf={(id) => names.get(id) ?? id}
          applyLabel={t`Create schedules`}
          changeLabel={(n) => (
            <Plural
              value={n}
              one="# schedule will be created"
              other="# schedules will be created"
            />
          )}
          onClose={() => setValues(null)}
          onApplied={onClose}
          testId="bulk-pm-create-dialog"
        >
          <p className="ui-muted">
            <Trans>«{title}» for each asset below; the server plans their work orders.</Trans>
          </p>
        </BulkDialog>
      ) : null}
    </div>
  );
}
