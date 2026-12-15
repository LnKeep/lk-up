// A saved report mailed on a schedule (contracts §91.3): on `/reports/saved/:id` a manager or an
// admin opens **Send by email…** — how often (every week on a weekday, every month on a day), at
// what time of the report's site's day (the device's zone for a report over every site), to
// which managers and admins — and sees this report's schedules with their next run, the last
// sending, «Send me a copy now», Edit and Delete. The schedules live on the server
// (`/api/report-schedules`, server-only rows), so the panel works online; it says when email is
// off on the server (nothing is sent then). `/settings/report-schedules` lists every schedule
// the person may see with the same rows (`ScheduleList`).

import { Trans, useLingui } from "@lingui/react/macro";
import {
  type Actor,
  isTimeZone,
  REPORT_SCHEDULE_MONTH_DAY_MAX,
  REPORT_SCHEDULE_RECIPIENTS_MAX,
  ROLES,
  type Role,
  roleAt,
  roleAtLeast,
} from "@lkup/schema";
import { Button, Dialog, Field, Input, Select } from "@lkup/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";
import {
  type ReportSchedule,
  type ReportScheduleInput,
  type ReportScheduleList,
  useAdminApi,
} from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { fieldString, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** `07:00` → 420; null for anything else. */
export function minuteOf(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}

/** 420 → `07:00`. */
export function timeOf(minute: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

/** The words of a schedule's rule and moments, in the reader's language. */
export function useScheduleWords(): {
  weekday(n: number): string;
  rule(s: Pick<ReportSchedule, "frequency" | "weekday" | "month_day" | "minute">): string;
  moment(ms: number | null, zone: string): string;
} {
  const { t, i18n } = useLingui();
  return useMemo(() => {
    const names = new Intl.DateTimeFormat(i18n.locale, { weekday: "long", timeZone: "UTC" });
    // 2024-01-01 was a Monday
    const weekday = (n: number) => names.format(Date.UTC(2024, 0, n));
    const rule = (s: Pick<ReportSchedule, "frequency" | "weekday" | "month_day" | "minute">) => {
      const time = timeOf(s.minute);
      if (s.frequency === "weekly") {
        const day = weekday(s.weekday ?? 1);
        return t`Every ${day} at ${time}`;
      }
      const day = s.month_day ?? 1;
      return t`On day ${day} of every month at ${time}`;
    };
    const moment = (ms: number | null, zone: string) => {
      if (ms === null) return "—";
      try {
        return new Intl.DateTimeFormat(i18n.locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: zone,
        }).format(ms);
      } catch {
        return new Date(ms).toISOString();
      }
    };
    return { weekday, rule, moment };
  }, [t, i18n.locale]);
}

/** The managers and admins of the report's site (anywhere for a report over every site). */
function useRecipientChoices(
  siteId: string | null,
): Array<{ id: string; name: string; email: string | null }> {
  const people = useLive("person");
  const memberships = useLive("membership");
  return useMemo(() => {
    const roles = new Map<string, Record<string, Role>>();
    for (const m of memberships) {
      const person = fieldString(m, "person_id");
      const site = fieldString(m, "site_id");
      const role = m.fields.role;
      if (!person || !site || !(ROLES as readonly unknown[]).includes(role)) continue;
      const own = roles.get(person) ?? {};
      const prev = own[site];
      if (!prev || ROLES.indexOf(role as Role) > ROLES.indexOf(prev)) own[site] = role as Role;
      roles.set(person, own);
    }
    const out: Array<{ id: string; name: string; email: string | null }> = [];
    for (const p of people) {
      const siteRoles = roles.get(p.entity_id);
      if (!siteRoles) continue;
      const sites = Object.keys(siteRoles);
      const highest = sites.reduce<Role | null>((h, s) => {
        const r = siteRoles[s] as Role;
        return h === null || ROLES.indexOf(r) > ROLES.indexOf(h) ? r : h;
      }, null);
      if (!highest) continue;
      const actor: Actor = {
        person_id: p.entity_id,
        role: highest,
        site_ids: sites,
        site_roles: siteRoles,
      };
      const leads = siteId
        ? roleAtLeast(roleAt(actor, siteId), "manager")
        : sites.some((s) => roleAtLeast(roleAt(actor, s), "manager"));
      if (!leads) continue;
      const email = fieldString(p, "email");
      out.push({
        id: p.entity_id,
        name: fieldString(p, "name") ?? "",
        email: email && email.trim() !== "" ? email : null,
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [people, memberships, siteId]);
}

/** The wording of a failed schedule call. */
function useScheduleError(): (e: unknown) => string {
  const { t } = useLingui();
  return useCallback(
    (e: unknown) => {
      if (isSyncError(e, "recipient_not_allowed")) {
        return t`Only managers and administrators of this report's site can receive it.`;
      }
      if (isSyncError(e, "too_many_schedules")) {
        return t`This report has as many schedules as it may. Delete one first.`;
      }
      if (isSyncError(e, "email_off")) {
        return t`Email is not set up on this server, so nothing can be sent.`;
      }
      if (isSyncError(e, "nothing_to_send")) {
        return t`Nothing to send: you need an email address in your profile.`;
      }
      if (isSyncError(e, "invalid")) return t`Check the fields and try again.`;
      if (isSyncError(e) && e.status === 403) {
        return t`Only managers and administrators who can read this report may schedule it.`;
      }
      if (isSyncError(e)) return t`The server refused the request (${e.code}).`;
      return t`Could not reach the server. Check the connection and try again.`;
    },
    [t],
  );
}

/** The schedule form (new or edit): its own dialog. */
function ScheduleForm({
  reportId,
  siteId,
  zone,
  editing,
  onClose,
  onSaved,
}: {
  reportId: string;
  siteId: string | null;
  zone: string;
  editing: ReportSchedule | null;
  onClose(): void;
  onSaved(): void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const describe = useScheduleError();
  const words = useScheduleWords();
  const choices = useRecipientChoices(siteId);
  const ids = { frequency: useId(), day: useId(), time: useId() };
  const [frequency, setFrequency] = useState<"weekly" | "monthly">(editing?.frequency ?? "weekly");
  const [weekday, setWeekday] = useState(editing?.weekday ?? 1);
  const [monthDay, setMonthDay] = useState(editing?.month_day ?? 1);
  const [time, setTime] = useState(timeOf(editing?.minute ?? 420));
  const [recipients, setRecipients] = useState<string[]>(
    editing?.recipients.map((r) => r.person_id) ?? [],
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const tz = editing?.timezone ?? zone;
  const minute = minuteOf(time);

  async function save(): Promise<void> {
    setProblem(null);
    if (minute === null) {
      setProblem(t`Enter a time such as 07:00.`);
      return;
    }
    if (recipients.length === 0) {
      setProblem(t`Choose at least one person.`);
      return;
    }
    const input: Omit<ReportScheduleInput, "report_id"> = {
      frequency,
      weekday: frequency === "weekly" ? weekday : null,
      month_day: frequency === "monthly" ? monthDay : null,
      minute,
      timezone: isTimeZone(tz) ? tz : "UTC",
      recipients,
    };
    setBusy(true);
    try {
      if (editing) await api.updateReportSchedule(editing.id, input);
      else await api.createReportSchedule({ report_id: reportId, ...input });
      onSaved();
    } catch (e) {
      setProblem(describe(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={editing ? <Trans>Change the schedule</Trans> : <Trans>Send by email</Trans>}
      closeLabel={t`Close`}
      busy={busy}
      onClose={onClose}
      data-testid="rs-dialog"
      actions={
        <>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => void save()}
            data-testid="rs-save"
          >
            <Trans>Save schedule</Trans>
          </Button>
          <Button disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </>
      }
    >
      <div className="rs-form">
        <Field label={t`How often`} htmlFor={ids.frequency}>
          <Select
            id={ids.frequency}
            value={frequency}
            data-testid="rs-frequency"
            onChange={(e) => setFrequency(e.target.value === "monthly" ? "monthly" : "weekly")}
          >
            <option value="weekly">{t`Every week`}</option>
            <option value="monthly">{t`Every month`}</option>
          </Select>
        </Field>
        <Field label={frequency === "weekly" ? t`On` : t`On day`} htmlFor={ids.day}>
          {frequency === "weekly" ? (
            <Select
              id={ids.day}
              value={String(weekday)}
              data-testid="rs-day"
              onChange={(e) => setWeekday(Number(e.target.value))}
            >
              {WEEKDAYS.map((d) => (
                <option key={d} value={String(d)}>
                  {words.weekday(d)}
                </option>
              ))}
            </Select>
          ) : (
            <Select
              id={ids.day}
              value={String(monthDay)}
              data-testid="rs-day"
              onChange={(e) => setMonthDay(Number(e.target.value))}
            >
              {Array.from({ length: REPORT_SCHEDULE_MONTH_DAY_MAX }, (_, i) => i + 1).map((d) => (
                <option key={d} value={String(d)}>
                  {String(d)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={t`At`} htmlFor={ids.time}>
          <Input
            id={ids.time}
            type="time"
            value={time}
            data-testid="rs-time"
            onChange={(e) => setTime(e.target.value)}
          />
        </Field>
        <p className="ui-muted settings__note" data-testid="rs-zone">
          <Trans>Times are in {tz}.</Trans>
        </p>
        <fieldset className="rs-recipients" data-testid="rs-recipients">
          <legend>
            <Trans>Send to</Trans>
          </legend>
          {choices.length === 0 ? (
            <p className="ui-muted">
              <Trans>No manager or administrator can receive this report.</Trans>
            </p>
          ) : null}
          {choices.map((p) => {
            const checked = recipients.includes(p.id);
            const full = !checked && recipients.length >= REPORT_SCHEDULE_RECIPIENTS_MAX;
            return (
              <label key={p.id} className="rb-check">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={(p.email === null && !checked) || full}
                  data-testid={`rs-recipient-${p.id}`}
                  onChange={(e) =>
                    setRecipients((list) =>
                      e.target.checked ? [...list, p.id] : list.filter((id) => id !== p.id),
                    )
                  }
                />
                {p.name}
                {p.email === null ? (
                  <span className="ui-muted">
                    {" "}
                    <Trans>(no email address)</Trans>
                  </span>
                ) : null}
              </label>
            );
          })}
        </fieldset>
        <p className="ui-muted settings__note">
          <Trans>
            Each person gets a PDF and a CSV file of the report in their own language. The report's
            period is read when it is sent: «Last 7 days» on a weekly schedule covers the week
            before.
          </Trans>
        </p>
        {problem ? (
          <p className="ui-error" role="alert" data-testid="rs-problem">
            {problem}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/** Schedules as rows: the rule, who gets it, the next run and the last sending, the actions. */
export function ScheduleList({
  schedules,
  showReport,
  onChanged,
  onEdit,
}: {
  schedules: readonly ReportSchedule[];
  showReport: boolean;
  onChanged(): void;
  onEdit?(schedule: ReportSchedule): void;
}) {
  const { t } = useLingui();
  const api = useAdminApi();
  const describe = useScheduleError();
  const words = useScheduleWords();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ReportSchedule | null>(null);

  async function copy(s: ReportSchedule): Promise<void> {
    setBusy(s.id);
    setNote(null);
    try {
      const { to } = await api.sendReportScheduleCopy(s.id);
      setNote(t`A copy is on its way to ${to}.`);
    } catch (e) {
      setNote(describe(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove(s: ReportSchedule): Promise<void> {
    setBusy(s.id);
    setNote(null);
    try {
      await api.deleteReportSchedule(s.id);
      setRemoving(null);
      onChanged();
    } catch (e) {
      setNote(describe(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <ul className="rs-list" data-testid="rs-list">
        {schedules.map((s) => {
          const people = s.recipients.map((r) => r.name || r.person_id).join(", ");
          const next = words.moment(s.next_run, s.timezone);
          const last = words.moment(s.last_sent_at, s.timezone);
          return (
            <li key={s.id} className="rs-item" data-testid="rs-item">
              {showReport ? (
                <p className="rs-item__report">
                  {s.report_deleted ? (
                    <Trans>A deleted report</Trans>
                  ) : (
                    <Link to={`/reports/saved/${s.report_id}`}>{s.report_name}</Link>
                  )}
                </p>
              ) : null}
              <p className="rs-item__rule" data-testid="rs-rule">
                {words.rule(s)}
              </p>
              <p className="ui-muted">
                <Trans>To: {people}</Trans>
              </p>
              <p className="ui-muted">
                {s.report_deleted ? (
                  <Trans>Nothing is sent: the report was deleted.</Trans>
                ) : (
                  <Trans>
                    Next: {next} · Last sent: {last}
                  </Trans>
                )}
              </p>
              <div className="rs-item__actions">
                {s.report_deleted ? null : (
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void copy(s)}
                    data-testid="rs-copy"
                  >
                    <Trans>Send me a copy now</Trans>
                  </Button>
                )}
                {onEdit && !s.report_deleted ? (
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => onEdit(s)}
                    data-testid="rs-edit"
                  >
                    <Trans>Edit</Trans>
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy !== null}
                  onClick={() => setRemoving(s)}
                  data-testid="rs-delete"
                >
                  <Trans>Delete…</Trans>
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="export__status" aria-live="polite" data-testid="rs-note">
        {note}
      </p>
      {removing ? (
        <Dialog
          title={<Trans>Stop sending this report?</Trans>}
          closeLabel={t`Close`}
          busy={busy !== null}
          onClose={() => setRemoving(null)}
          data-testid="rs-delete-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy !== null}
                onClick={() => void remove(removing)}
                data-testid="rs-delete-confirm"
              >
                <Trans>Delete schedule</Trans>
              </Button>
              <Button disabled={busy !== null} onClick={() => setRemoving(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>The report itself stays; only its sending by email stops.</Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}

/** Loads the schedules (of one report, or every one the person may see) from the server. */
export function useReportSchedules(reportId?: string): {
  list: ReportScheduleList | null;
  error: string | null;
  reload(): void;
} {
  const api = useAdminApi();
  const describe = useScheduleError();
  const online = useOnline();
  const [list, setList] = useState<ReportScheduleList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` asks for a reload
  useEffect(() => {
    if (!online) return;
    let live = true;
    api
      .listReportSchedules(reportId)
      .then((next) => {
        if (!live) return;
        setList(next);
        setError(null);
      })
      .catch((e: unknown) => {
        if (live) setError(describe(e));
      });
    return () => {
      live = false;
    };
  }, [api, describe, online, reportId, round]);
  return { list, error, reload: () => setRound((n) => n + 1) };
}

/** The saved report page's panel: **Send by email…** and this report's schedules. */
export function ReportSchedules({
  reportId,
  siteId,
  zone,
}: {
  reportId: string;
  siteId: string | null;
  /** The report's site's zone, the device's for a report over every site. */
  zone: string;
}) {
  const online = useOnline();
  const { list, error, reload } = useReportSchedules(reportId);
  const [form, setForm] = useState<{ editing: ReportSchedule | null } | null>(null);
  const schedules = list?.schedules ?? [];
  return (
    <section className="rs-panel" aria-labelledby="rs-title" data-testid="rs-panel">
      <h2 id="rs-title" className="settings__subtitle">
        <Trans>Sent by email</Trans>
      </h2>
      {!online ? (
        <p className="ui-muted settings__note">
          <Trans>Schedules are kept on the server: connect to see or change them.</Trans>
        </p>
      ) : null}
      {list?.email === "off" ? (
        <p className="settings__note" data-testid="rs-email-off">
          <Trans>
            Email is not set up on this server, so nothing will be sent. An administrator sets it up
            under Settings → Notifications.
          </Trans>
        </p>
      ) : null}
      {error ? (
        <p className="ui-error" role="alert">
          {error}
        </p>
      ) : null}
      {schedules.length > 0 ? (
        <ScheduleList
          schedules={schedules}
          showReport={false}
          onChanged={reload}
          onEdit={(s) => setForm({ editing: s })}
        />
      ) : list ? (
        <p className="ui-muted settings__note">
          <Trans>This report is not sent by email yet.</Trans>
        </p>
      ) : null}
      <Button
        disabled={!online || list === null}
        onClick={() => setForm({ editing: null })}
        data-testid="rb-email"
      >
        <Trans>Send by email…</Trans>
      </Button>
      {form ? (
        <ScheduleForm
          reportId={reportId}
          siteId={siteId}
          zone={zone}
          editing={form.editing}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
