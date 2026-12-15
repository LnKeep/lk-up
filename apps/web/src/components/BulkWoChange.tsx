// **Change…** of the Work orders list (contracts §79.2): one field at a time for the picked rows —
// Status (only the moves the machine allows from the picked statuses, a hold asks for one reason
// for all — a built-in one or a configurable one of the rows' sites, §96.3: a row whose site does
// not have it is skipped), Assignee (the people of the rows' sites), Team, Priority, Due, Category — then the
// plan of `lib/bulk.ts` (who changes, who is skipped and why) and Apply (`BulkDialog`). A bulk
// Start or Done does not run the person's timer: a timer is one person on one work order.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import {
  HOLD_REASONS,
  type HoldReason,
  PRIORITIES,
  type Priority,
  switchedOff,
  type WoStatus,
} from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import {
  type BulkWoRow,
  planBulk,
  reachableStatuses,
  type WoBulkChange,
  type WoBulkField,
} from "../lib/bulk.ts";
import { CategorySelect } from "../lib/categories.tsx";
import { DEF_PREFIX, holdReasonsInScope, useHoldReasonDefs } from "../lib/hold-reasons.ts";
import type { WoListRow } from "../lib/lists/work-orders.tsx";
import { scanFactsByWorkOrder } from "../lib/scan-confirm.ts";
import { type Selection, selectedShown } from "../lib/selection.ts";
import { bulkSkillWarnings, useWarningData } from "../lib/skills.ts";
import { teamFits, useTeams } from "../lib/teams.ts";
import { isWoStatus, usePersonNames, useSiteNames, useWoLabels } from "../lib/work-orders.tsx";
import { useSync } from "../sync/context.tsx";
import { useActor, useReplica } from "../sync/replica.ts";
import { BulkDialog } from "./BulkDialog.tsx";
import { SelectionBar } from "./list/Selection.tsx";
import { usePickLists } from "./PmForm.tsx";
import { useSkillWarningText } from "./SkillsField.tsx";

/** Rows the bulk dialog names with a skill warning before «and n more». */
const BULK_WARNINGS_SHOWN = 5;

export interface BulkWoPick extends BulkWoRow {
  /** «WO-12 Gearbox noise». */
  label: string;
}

export function BulkWoChange({
  rows,
  onClose,
}: {
  rows: readonly BulkWoPick[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const labels = useWoLabels();
  const teams = useTeams();
  const lists = usePickLists(actor?.site_ids ?? []);
  const ids = { field: useId(), value: useId(), reason: useId() };
  const statuses = useMemo(
    () =>
      reachableStatuses(
        rows.map((r) => (isWoStatus(r.fields.status) ? r.fields.status : ("open" as WoStatus))),
        // Contracts §118.6: Close is not offered when the person's custom role took it away at every
        // selected row's site (the plan would skip each of them).
      ).filter(
        (to) =>
          to !== "closed" ||
          !actor ||
          rows.length === 0 ||
          !rows.every((r) =>
            switchedOff(
              actor,
              "close_work_orders",
              typeof r.fields.site_id === "string" ? r.fields.site_id : null,
            ),
          ),
      ),
    [rows, actor],
  );
  const sites = useMemo(
    () => new Set(rows.map((r) => (typeof r.fields.site_id === "string" ? r.fields.site_id : ""))),
    [rows],
  );
  const people = useMemo(() => {
    const byId = new Map<string, string>();
    for (const site of sites) {
      for (const p of lists.members.get(site) ?? []) byId.set(p.id, p.label);
    }
    return [...byId]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [sites, lists.members]);
  const teamOptions = useMemo(
    () => teams.live.filter((team) => team.site_id === null || sites.has(team.site_id)),
    [teams, sites],
  );
  // Contracts §96.3: the configurable hold reasons of the rows' sites (each site's, then the
  // org-wide ones), as the single Hold sheet lists them for one work order.
  const holdDefs = useHoldReasonDefs();
  const siteNames = useSiteNames();
  const holdChoices = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ id: string; label: string }> = [];
    for (const site of [...sites].sort()) {
      for (const def of holdReasonsInScope(holdDefs.live, site)) {
        if (seen.has(def.id)) continue;
        seen.add(def.id);
        const where = def.site_id !== null && sites.size > 1 ? siteNames.get(def.site_id) : null;
        out.push({ id: def.id, label: where ? `${def.label} · ${where}` : def.label });
      }
    }
    // org-wide ones last, as on the card
    const org = new Set(holdDefs.live.filter((d) => d.site_id === null).map((d) => d.id));
    return [...out.filter((d) => !org.has(d.id)), ...out.filter((d) => org.has(d.id))];
  }, [sites, holdDefs, siteNames]);

  // Contracts §89: the scans the picked work orders have (Start / Done past a missing one).
  const scanRows = useReplica("scan_confirmation");
  const scanFacts = useMemo(() => scanFactsByWorkOrder(scanRows), [scanRows]);
  const [field, setField] = useState<WoBulkField>("status");
  const [to, setTo] = useState<WoStatus | "">(statuses[0] ?? "");
  /** A built-in reason, or `def:<id>` for a configurable one (the card's `DEF_PREFIX`). */
  const [reason, setReason] = useState<string>("");
  const [person, setPerson] = useState("");
  const [team, setTeam] = useState("");
  const [priority, setPriority] = useState<Priority>("medium");
  const [due, setDue] = useState("");
  const [category, setCategory] = useState("");

  const change: WoBulkChange | null =
    field === "status"
      ? to === ""
        ? null
        : {
            field,
            to,
            reason:
              to === "on_hold" && reason !== "" && !reason.startsWith(DEF_PREFIX)
                ? (reason as HoldReason)
                : null,
            reasonDefId:
              to === "on_hold" && reason.startsWith(DEF_PREFIX)
                ? reason.slice(DEF_PREFIX.length)
                : null,
          }
      : field === "assignee"
        ? { field, person: person || null }
        : field === "team"
          ? { field, team: team || null }
          : field === "priority"
            ? { field, priority }
            : field === "due"
              ? { field, date: due }
              : { field, category: category || null };
  // Planned on each render (a choice, a sync): a few hundred rows of pure checks.
  const plan = change
    ? planBulk(rows, change, actor, {
        now: Date.now(),
        personId: sync.personId,
        isMember: (p, site) => (lists.members.get(site) ?? []).some((m) => m.id === p),
        teamFits: (id, site) => teamFits(teams, id, site),
        scanFacts: (id) => scanFacts.get(id) ?? [],
        holdReasonFits: (defId, site) =>
          holdReasonsInScope(holdDefs.live, site).some((d) => d.id === defId),
      })
    : null;
  const names = useMemo(() => new Map(rows.map((r) => [r.id, r.label])), [rows]);
  // Contracts §87.2: the changed rows that need a skill the new assignee is not certified for —
  // shown, never a skip (the plan above does not read them).
  const warningData = useWarningData();
  const personNames = usePersonNames();
  const warningText = useSkillWarningText();
  const skillWarnings =
    field === "assignee" && person && plan
      ? bulkSkillWarnings(rows, new Set(plan.changes.map((c) => c.id)), person, warningData)
      : [];
  const personName = personNames.get(person) ?? person;
  const holdProblem =
    field === "status" && to === "on_hold" && reason === ""
      ? t`Choose a reason to put the work orders on hold.`
      : null;

  const actionLabel: Record<WoStatus, string> = {
    in_progress: t`Start`,
    on_hold: t`Hold`,
    done: t`Done`,
    closed: t`Close`,
    open: t`Reopen`,
  };
  const count = rows.length;

  return (
    <BulkDialog
      title={t`Change ${count} work orders`}
      plan={plan}
      nameOf={(id) => names.get(id) ?? id}
      problem={holdProblem}
      onClose={onClose}
      testId="bulk-wo-dialog"
    >
      <Field label={t`Field`} htmlFor={ids.field}>
        <Select
          id={ids.field}
          value={field}
          onChange={(e) => setField(e.target.value as WoBulkField)}
          data-testid="bulk-field"
        >
          <option value="status">{t`Status`}</option>
          <option value="assignee">{t`Assignee`}</option>
          <option value="team">{t`Team`}</option>
          <option value="priority">{t`Priority`}</option>
          <option value="due">{t`Due`}</option>
          <option value="category">{t`Category`}</option>
        </Select>
      </Field>
      {field === "status" ? (
        <>
          <Field
            label={t`New status`}
            htmlFor={ids.value}
            hint={statuses.length === 0 ? t`No move is possible from these statuses.` : undefined}
          >
            <Select
              id={ids.value}
              value={to}
              onChange={(e) => setTo(e.target.value as WoStatus)}
              data-testid="bulk-value"
            >
              {statuses.map((s) => (
                <option key={s} value={s}>
                  {`${actionLabel[s]} → ${labels.status[s]}`}
                </option>
              ))}
            </Select>
          </Field>
          {to === "on_hold" ? (
            <Field label={t`Reason`} htmlFor={ids.reason}>
              <Select
                id={ids.reason}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                data-testid="bulk-hold-reason"
              >
                <option value="">{t`Choose a reason`}</option>
                {HOLD_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {labels.holdReason[r]}
                  </option>
                ))}
                {holdChoices.length > 0 ? (
                  <optgroup label={t`Your reasons`}>
                    {holdChoices.map((def) => (
                      <option key={def.id} value={`${DEF_PREFIX}${def.id}`}>
                        {def.label}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </Select>
            </Field>
          ) : null}
        </>
      ) : field === "assignee" ? (
        <Field label={t`Assignee`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={person}
            onChange={(e) => setPerson(e.target.value)}
            data-testid="bulk-value"
          >
            <option value="">{t`Unassigned`}</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          {skillWarnings.length > 0 ? (
            <div className="skill-warnings" role="status" data-testid="bulk-skill-warnings">
              {skillWarnings.slice(0, BULK_WARNINGS_SHOWN).map((row) => (
                <p key={row.id} className="wo__warn">
                  {`${names.get(row.id) ?? row.id}: ${row.warnings
                    .map((w) => warningText(w, personName))
                    .join("; ")}`}
                </p>
              ))}
              {skillWarnings.length > BULK_WARNINGS_SHOWN ? (
                <p className="ui-muted skill-warnings__note">
                  <Plural
                    value={skillWarnings.length - BULK_WARNINGS_SHOWN}
                    one="and # more work order"
                    other="and # more work orders"
                  />
                </p>
              ) : null}
              <p className="ui-muted skill-warnings__note">{t`You can still assign them.`}</p>
            </div>
          ) : null}
        </Field>
      ) : field === "team" ? (
        <Field label={t`Team`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={team}
            onChange={(e) => setTeam(e.target.value)}
            data-testid="bulk-value"
          >
            <option value="">{t`No team`}</option>
            {teamOptions.map((tm) => (
              <option key={tm.id} value={tm.id}>
                {tm.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : field === "priority" ? (
        <Field label={t`Priority`} htmlFor={ids.value}>
          <Select
            id={ids.value}
            value={priority}
            onChange={(e) => setPriority(e.target.value as Priority)}
            data-testid="bulk-value"
          >
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {labels.priority[p]}
              </option>
            ))}
          </Select>
        </Field>
      ) : field === "due" ? (
        <Field
          label={t`Due date`}
          htmlFor={ids.value}
          hint={t`The end of this day at each work order's site. Empty: no due date.`}
        >
          <Input
            id={ids.value}
            type="date"
            value={due}
            onChange={(e) => setDue(e.target.value)}
            data-testid="bulk-value"
          />
        </Field>
      ) : (
        <Field label={t`Category`} htmlFor={ids.value}>
          <CategorySelect
            id={ids.value}
            scope="work_order"
            value={category}
            onChange={setCategory}
          />
        </Field>
      )}
      <p className="ui-muted">
        <Trans>
          Each row gets the same change a single edit makes; the server checks each one.
        </Trans>
      </p>
    </BulkDialog>
  );
}

/**
 * The Work orders list's selection bar (contracts §79.1): the count, «Select all N shown», Change…
 * and Clear; Change… opens `BulkWoChange` on the picked rows that are still shown.
 */
export function WoSelectionBar({
  selection,
  shown,
  states,
  zoneOf,
}: {
  selection: Selection;
  shown: readonly WoListRow[];
  /** The work orders by id (their fields). */
  states: ReadonlyMap<string, EditableState>;
  zoneOf: (siteId: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const picked = selectedShown(selection.ids, shown, (r) => r.id);
  const rows: BulkWoPick[] = picked.flatMap((r) => {
    const state = states.get(r.id);
    if (!state) return [];
    const label = r.number ? `${r.number} ${r.title}` : r.title;
    return [{ id: r.id, fields: state.fields, zone: zoneOf(r.siteId), label }];
  });
  return (
    <>
      <SelectionBar
        selection={selection}
        selected={picked.length}
        shownIds={shown.map((r) => r.id)}
      >
        <Button
          size="sm"
          variant="primary"
          disabled={picked.length === 0}
          onClick={() => setOpen(true)}
          data-testid="bulk-change"
        >
          <Trans>Change…</Trans>
        </Button>
      </SelectionBar>
      {open && rows.length > 0 ? <BulkWoChange rows={rows} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
