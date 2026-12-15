// `/settings/shifts` (plan 6.1 П2; contracts §88): a site's shifts («Day» 07:00–15:30 Monday to
// Friday, «Night» 22:00–06:00 — an end at or before the start is the next morning) and its
// roster: who works which shift from when to when (no end = ongoing). A person's capacity on a day
// is the length of their shift that day (the calendar's Team week and the Technician load report
// read it through `capacityOn`), and the manager's home shows who is on now. Managers and admins
// of a site write its shifts and roster; everyone else who reads them sees the lists read-only (an
// operator their own roster lines). Every change goes through the sync queue; deleting a shift
// ends its roster with it in one `writeMany`.

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { crossesMidnight } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  lineCurrent,
  linesOfShift,
  SHIFT_NAME_MAX,
  type ShiftLineRow,
  type ShiftNameProblem,
  type ShiftRow,
  shiftNameProblem,
  shiftSites,
  useShifts,
  validShiftTime,
} from "../../lib/shifts.ts";
import { dateInZone } from "../../lib/wo-form.ts";
import { usePersonNames, useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** A Monday in UTC: weekday names through `Intl`, ISO order. */
const MONDAY = Date.UTC(2026, 0, 5, 12);
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];

export function ShiftsPage() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  if (actor === null) {
    return (
      <>
        <PageHeader title={t`Shifts`} />
        <p className="ui-muted settings__waiting" aria-live="polite">
          {sync.state.lastSyncAt === null ? (
            <Trans>Waiting for the first sync…</Trans>
          ) : (
            <Trans>You are not on any site yet.</Trans>
          )}
        </p>
      </>
    );
  }
  return <ShiftsScreen />;
}

/** Short weekday names in the page's language, by ISO weekday. */
function useWeekdayNames(): (d: number) => string {
  const { i18n } = useLingui();
  return useMemo(() => {
    const fmt = new Intl.DateTimeFormat(i18n.locale, { weekday: "short", timeZone: "UTC" });
    return (d: number) => fmt.format(MONDAY + (d - 1) * 86_400_000);
  }, [i18n.locale]);
}

/** «22:00–06:00 (next day)». */
function ShiftHours({ shift }: { shift: Pick<ShiftRow, "starts" | "ends"> }) {
  const range = `${shift.starts}–${shift.ends}`;
  return (
    <span className="ui-mono" data-testid="shift-hours">
      {crossesMidnight(shift.starts, shift.ends) ? <Trans>{range} (next day)</Trans> : range}
    </span>
  );
}

/** Today in the site's zone, the default start of a roster line. */
function useToday(): (siteId: string) => string {
  const sites = useLive("site");
  return (siteId) => {
    const site = sites.find((s) => s.entity_id === siteId);
    return dateInZone(Date.now(), fieldString(site, "timezone") ?? "UTC");
  };
}

type Editing = { kind: "new" } | { kind: "edit"; shift: ShiftRow } | null;

function ShiftsScreen() {
  const { t } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = useShifts();
  const names = usePersonNames();
  const siteNames = useSiteNames();
  const pending = usePendingKeys();
  const weekday = useWeekdayNames();
  const today = useToday();
  const writable = shiftSites(actor);
  const many = (actor?.site_ids.length ?? 0) > 1;
  const [editing, setEditing] = useState<Editing>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<ShiftRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mayEdit = (siteId: string) => writable.includes(siteId);
  const person = (id: string) => names.get(id) ?? t`Unknown person`;
  const currentLines = (shift: ShiftRow) =>
    linesOfShift(data, shift.id).filter((l) => lineCurrent(l, today(shift.site_id)));

  async function run(work: () => Promise<unknown>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function removeShift(shift: ShiftRow): Promise<void> {
    // The shift and its roster lines go together (one batch through the queue).
    const lines = linesOfShift(data, shift.id);
    const ok = await run(() =>
      sync.writeMany([
        ...lines.map((l) => ({
          entity: "shift_assignment",
          entity_id: l.id,
          kind: "delete" as const,
          payload: {},
        })),
        { entity: "shift", entity_id: shift.id, kind: "delete" as const, payload: {} },
      ]),
    );
    if (ok) setDeleting(null);
  }

  async function endLine(line: ShiftLineRow, on: string): Promise<void> {
    await run(() =>
      sync.write({
        entity: "shift_assignment",
        entity_id: line.id,
        kind: "update",
        payload: { to_date: on < line.from_date ? line.from_date : on },
      }),
    );
  }

  async function removeLine(line: ShiftLineRow): Promise<void> {
    await run(() =>
      sync.write({ entity: "shift_assignment", entity_id: line.id, kind: "delete", payload: {} }),
    );
  }

  const deletingName = deleting?.name ?? "";
  const deletingPeople = deleting ? currentLines(deleting).length : 0;
  return (
    <>
      <PageHeader
        title={t`Shifts`}
        description={t`When people work: each site's shifts and who is on which, from when to when.`}
      />
      {writable.length > 0 && editing === null ? (
        <p className="settings__form-actions">
          <Button
            variant="primary"
            data-testid="shift-new"
            onClick={() => setEditing({ kind: "new" })}
          >
            <Trans>New shift</Trans>
          </Button>
        </p>
      ) : null}
      {editing !== null ? (
        <ShiftForm
          key={editing.kind === "edit" ? editing.shift.id : "new"}
          shift={editing.kind === "edit" ? editing.shift : null}
          sites={writable}
          shifts={data.live}
          siteName={(id) => siteNames.get(id) ?? t`Another site`}
          onDone={() => setEditing(null)}
        />
      ) : null}
      <section className="wo__section" aria-labelledby="shifts-title" data-testid="shifts">
        <h2 id="shifts-title" className="wo__section-title">
          <Trans>Shifts</Trans>
        </h2>
        <AdminTable
          caption={t`Shifts`}
          empty={
            writable.length > 0
              ? t`No shifts yet. Add one: Day 07:00–15:30, Night 22:00–06:00.`
              : t`No shifts on your sites.`
          }
          rows={data.live}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Name`,
              render: (r) => (
                <span className="categories__label" data-testid="shift-name-cell">
                  {r.name}
                  {pending.has(`shift/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            ...(many
              ? [
                  {
                    key: "site",
                    header: t`Site`,
                    render: (r: ShiftRow) => siteNames.get(r.site_id) ?? t`Another site`,
                  },
                ]
              : []),
            { key: "hours", header: t`Hours`, render: (r) => <ShiftHours shift={r} /> },
            {
              key: "days",
              header: t`Days`,
              render: (r) => <span data-testid="shift-days">{r.days.map(weekday).join(", ")}</span>,
            },
            {
              key: "people",
              header: t`People`,
              align: "end",
              phone: "end",
              render: (r) => <span className="ui-mono">{currentLines(r).length}</span>,
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                mayEdit(r.site_id) ? (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy || editing !== null}
                      onClick={() => setEditing({ kind: "edit", shift: r })}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      onClick={() => setDeleting(r)}
                    >
                      <Trans>Delete</Trans>
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
      </section>
      <section className="wo__section" aria-labelledby="roster-title" data-testid="roster">
        <h2 id="roster-title" className="wo__section-title">
          <Trans>Roster</Trans>
        </h2>
        {data.live.some((s) => mayEdit(s.site_id)) && !adding ? (
          <p className="settings__form-actions">
            <Button data-testid="roster-add" onClick={() => setAdding(true)}>
              <Trans>Add to roster</Trans>
            </Button>
          </p>
        ) : null}
        {adding ? (
          <RosterForm
            shifts={data.live.filter((s) => mayEdit(s.site_id))}
            today={today}
            onDone={() => setAdding(false)}
          />
        ) : null}
        <AdminTable
          caption={t`Roster`}
          empty={t`Nobody is on a shift yet.`}
          rows={data.lines.filter((l) => data.byId.get(l.shift_id)?.deleted === false)}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "person",
              header: t`Person`,
              render: (r) => (
                <span className="categories__label" data-testid="roster-person">
                  {person(r.person_id)}
                  {pending.has(`shift_assignment/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            {
              key: "shift",
              header: t`Shift`,
              render: (r) => (
                <span data-testid="roster-shift">{data.byId.get(r.shift_id)?.name ?? ""}</span>
              ),
            },
            {
              key: "from",
              header: t`From`,
              render: (r) => <span className="ui-mono">{r.from_date}</span>,
            },
            {
              key: "to",
              header: t`To`,
              render: (r) =>
                r.to_date === null ? (
                  <span className="ui-muted">{t`Ongoing`}</span>
                ) : (
                  <span className="ui-mono">{r.to_date}</span>
                ),
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                mayEdit(r.site_id) ? (
                  <span className="settings__badges">
                    {r.to_date === null ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        data-testid="roster-end"
                        onClick={() => void endLine(r, today(r.site_id))}
                      >
                        <Trans>End today</Trans>
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      data-testid="roster-remove"
                      onClick={() => void removeLine(r)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  </span>
                ) : null,
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {deleting ? (
        <Dialog
          title={t`Delete “${deletingName}”?`}
          onClose={() => setDeleting(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="shift-delete"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void removeShift(deleting)}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Plural
              value={deletingPeople}
              _0="Nobody is on it now."
              one="# person is on it now."
              other="# people are on it now."
            />{" "}
            <Trans>
              Its roster goes with it; those people are planned by their hours per week again.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

function ShiftForm({
  shift,
  sites,
  shifts,
  siteName,
  onDone,
}: {
  /** The shift being edited; null for a new one. */
  shift: ShiftRow | null;
  /** The sites where this person may keep shifts. */
  sites: readonly string[];
  shifts: readonly ShiftRow[];
  siteName: (id: string) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const weekday = useWeekdayNames();
  const ids = { name: useId(), site: useId(), starts: useId(), ends: useId() };
  const [name, setName] = useState(shift?.name ?? "");
  const [site, setSite] = useState(shift?.site_id ?? sites[0] ?? "");
  const [starts, setStarts] = useState(shift?.starts ?? "07:00");
  const [ends, setEnds] = useState(shift?.ends ?? "15:30");
  const [days, setDays] = useState<number[]>(shift?.days ?? [1, 2, 3, 4, 5]);
  const [problem, setProblem] = useState<ShiftNameProblem | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const problemText: Record<ShiftNameProblem, string> = {
    empty: t`The name cannot be empty.`,
    too_long: t`At most ${SHIFT_NAME_MAX} characters.`,
    taken: t`There is already a shift with this name on this site.`,
  };

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const clean = name.trim().replace(/\s+/g, " ");
    const found = shiftNameProblem(clean, shifts, site, shift?.id ?? null);
    setProblem(found);
    if (found) return;
    if (!validShiftTime(starts) || !validShiftTime(ends)) {
      setFailure(t`Enter the start and the end as hours and minutes, like 07:00.`);
      return;
    }
    if (days.length === 0) {
      setFailure(t`Choose at least one day.`);
      return;
    }
    const sorted = [...days].sort((a, b) => a - b);
    setBusy(true);
    setFailure(null);
    try {
      if (shift === null) {
        await sync.write({
          entity: "shift",
          kind: "create",
          payload: { site_id: site, name: clean, starts, ends, days: sorted },
        });
      } else {
        // Only what changed (the UI never sends whole forms).
        const patch: Record<string, unknown> = {};
        if (clean !== shift.name) patch.name = clean;
        if (starts !== shift.starts) patch.starts = starts;
        if (ends !== shift.ends) patch.ends = ends;
        if (sorted.join(",") !== shift.days.join(",")) patch.days = sorted;
        if (Object.keys(patch).length > 0) {
          await sync.write({
            entity: "shift",
            entity_id: shift.id,
            kind: "update",
            payload: patch,
          });
        }
      }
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
      aria-label={shift ? t`Edit shift` : t`New shift`}
      data-testid="shift-form"
    >
      <h2 className="settings__subtitle">{shift ? t`Edit shift` : t`New shift`}</h2>
      <Field label={t`Name`} htmlFor={ids.name} error={problem ? problemText[problem] : undefined}>
        <Input
          id={ids.name}
          value={name}
          maxLength={SHIFT_NAME_MAX}
          invalid={problem !== null}
          disabled={busy}
          placeholder={t`e.g. Night`}
          data-testid="shift-name"
          onChange={(e) => {
            setName(e.target.value);
            setProblem(null);
            setFailure(null);
          }}
        />
      </Field>
      {shift === null && sites.length > 1 ? (
        <Field label={t`Site`} htmlFor={ids.site}>
          <Select
            id={ids.site}
            value={site}
            disabled={busy}
            data-testid="shift-site"
            onChange={(e) => {
              setSite(e.target.value);
              setProblem(null);
            }}
          >
            {sites.map((s) => (
              <option key={s} value={s}>
                {siteName(s)}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={t`Starts`} htmlFor={ids.starts}>
        <Input
          id={ids.starts}
          type="time"
          className="ui-mono"
          value={starts}
          disabled={busy}
          data-testid="shift-starts"
          onChange={(e) => {
            setStarts(e.target.value);
            setFailure(null);
          }}
        />
      </Field>
      <Field
        label={t`Ends`}
        htmlFor={ids.ends}
        hint={t`An end at or before the start is the next morning (a night shift).`}
      >
        <Input
          id={ids.ends}
          type="time"
          className="ui-mono"
          value={ends}
          disabled={busy}
          data-testid="shift-ends"
          onChange={(e) => {
            setEnds(e.target.value);
            setFailure(null);
          }}
        />
      </Field>
      <fieldset className="settings__days" disabled={busy} data-testid="shift-days-pick">
        <legend>
          <Trans>Days it starts on</Trans>
        </legend>
        {WEEKDAYS.map((d) => (
          <label key={d} className="settings__check">
            <input
              type="checkbox"
              checked={days.includes(d)}
              onChange={(e) => {
                setFailure(null);
                setDays(e.target.checked ? [...days, d] : days.filter((x) => x !== d));
              }}
              data-testid={`shift-day-${d}`}
            />
            {weekday(d)}
          </label>
        ))}
      </fieldset>
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="shift-save">
          {shift ? t`Save shift` : t`Add shift`}
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}

/** People with a live membership at a site (who can be on its roster). */
function usePeopleOfSite(siteId: string): string[] {
  const memberships = useLive("membership");
  return useMemo(() => {
    const ids = new Set<string>();
    for (const m of memberships) {
      const p = fieldString(m, "person_id");
      if (p && m.fields.site_id === siteId) ids.add(p);
    }
    return [...ids];
  }, [memberships, siteId]);
}

function RosterForm({
  shifts,
  today,
  onDone,
}: {
  /** The live shifts this person may roster. */
  shifts: readonly ShiftRow[];
  today: (siteId: string) => string;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const names = usePersonNames();
  const ids = { shift: useId(), person: useId(), from: useId(), to: useId() };
  const [shiftId, setShiftId] = useState(shifts[0]?.id ?? "");
  const shift = shifts.find((s) => s.id === shiftId) ?? null;
  const siteId = shift?.site_id ?? "";
  const people = usePeopleOfSite(siteId)
    .map((id) => ({ id, name: names.get(id) ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const [personId, setPersonId] = useState("");
  const [from, setFrom] = useState(() => today(siteId));
  const [to, setTo] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !shift) return;
    if (personId === "") {
      setFailure(t`Choose a person.`);
      return;
    }
    if (from === "") {
      setFailure(t`Choose the first day.`);
      return;
    }
    if (to !== "" && to < from) {
      setFailure(t`The last day cannot be before the first.`);
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await sync.write({
        entity: "shift_assignment",
        kind: "create",
        payload: {
          site_id: shift.site_id,
          person_id: personId,
          shift_id: shift.id,
          from_date: from,
          to_date: to === "" ? null : to,
        },
      });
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
      aria-label={t`Add to roster`}
      data-testid="roster-form"
    >
      <Field label={t`Shift`} htmlFor={ids.shift}>
        <Select
          id={ids.shift}
          value={shiftId}
          disabled={busy}
          data-testid="roster-shift-pick"
          onChange={(e) => {
            setShiftId(e.target.value);
            setPersonId("");
          }}
        >
          {shifts.map((s) => (
            <option key={s.id} value={s.id}>
              {`${s.name} · ${s.starts}–${s.ends}`}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`Person`} htmlFor={ids.person}>
        <Select
          id={ids.person}
          value={personId}
          disabled={busy}
          data-testid="roster-person-pick"
          onChange={(e) => {
            setPersonId(e.target.value);
            setFailure(null);
          }}
        >
          <option value="">{t`Choose…`}</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t`From`} htmlFor={ids.from}>
        <Input
          id={ids.from}
          type="date"
          value={from}
          disabled={busy}
          data-testid="roster-from"
          onChange={(e) => {
            setFrom(e.target.value);
            setFailure(null);
          }}
        />
      </Field>
      <Field
        label={t`To`}
        htmlFor={ids.to}
        optional={t`optional`}
        hint={t`Leave it empty while the person stays on this shift.`}
      >
        <Input
          id={ids.to}
          type="date"
          value={to}
          disabled={busy}
          data-testid="roster-to"
          onChange={(e) => {
            setTo(e.target.value);
            setFailure(null);
          }}
        />
      </Field>
      {failure ? (
        <p className="ui-field__error" role="alert">
          {failure}
        </p>
      ) : null}
      <div className="settings__form-actions">
        <Button type="submit" variant="primary" disabled={busy} data-testid="roster-save">
          <Trans>Add to roster</Trans>
        </Button>
        <Button disabled={busy} onClick={onDone}>
          {t`Cancel`}
        </Button>
      </div>
    </form>
  );
}
