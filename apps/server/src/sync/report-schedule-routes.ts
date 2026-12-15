// The scheduled reports' endpoints (contracts §91.3): managers and admins schedule a saved report
// they can read — weekly or monthly at a local time — for managers and admins where the report
// reads (its site, or anywhere for a report over every site). The rows are server-only
// (`report_schedule`), so these routes are their only way in; an operator, a technician or a
// viewer gets 403 (`ADMIN_ENDPOINTS` of the p8 e2e). Every change is audited.
//
//   GET    /api/report-schedules[?report=<id>]  → { email: on|off, schedules: [...] }
//   POST   /api/report-schedules                 → 201 { schedule }
//   PATCH  /api/report-schedules/:id             → 200 { schedule }
//   DELETE /api/report-schedules/:id             → 204
//   POST   /api/report-schedules/:id/copy        → 200 { to }  (a copy to the caller now)

import {
  isRecipientList,
  REPORT_SCHEDULE_FREQUENCIES,
  type ReportScheduleRule,
  reportScheduleRuleProblem,
  roleAtLeast,
  ulid,
} from "@lkup/schema";
import type { EditableLike } from "@lkup/schema/report-data";
import { type Context, Hono } from "hono";
import { clientVersionGate, MIN_CLIENT_VERSION } from "../client-version.ts";
import type { ClientIp } from "./account.ts";
import { actorOf, isLivePerson } from "./notify-rules.ts";
import {
  lastSending,
  leadsAt,
  mayReadReport,
  type ReportScheduleRow,
  scheduleRow,
  scheduleRows,
} from "./report-schedules.ts";
import { requireSession, type SyncEnv } from "./routes.ts";
import type { SyncRuntime } from "./runtime.ts";

/** The most schedules one saved report may have. */
export const REPORT_SCHEDULES_PER_REPORT = 10;

export interface ReportScheduleRouteOptions {
  minClientVersion?: string;
  clientIp?: ClientIp;
}

export interface ReportScheduleView {
  id: string;
  report_id: string;
  report_name: string;
  /** The saved report is gone: the schedule sends nothing. */
  report_deleted: boolean;
  site_id: string | null;
  frequency: ReportScheduleRow["frequency"];
  weekday: number | null;
  month_day: number | null;
  minute: number;
  timezone: string;
  recipients: Array<{ person_id: string; name: string; has_email: boolean; allowed: boolean }>;
  created_by: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  next_run: number | null;
  last_due_at: number | null;
  last_sent_at: number | null;
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function text(fields: Record<string, unknown> | undefined, key: string): string | null {
  const v = fields?.[key];
  return typeof v === "string" && v !== "" ? v : null;
}

export function registerReportScheduleRoutes(
  app: Hono,
  runtime: SyncRuntime,
  opts: ReportScheduleRouteOptions = {},
): void {
  const r = new Hono<SyncEnv>();
  const base = "/api/report-schedules";
  for (const path of [base, `${base}/*`]) {
    r.use(path, async (c, next) => {
      if (runtime.restoring) return c.json({ error: "restoring" }, 503);
      await next();
    });
    r.use(path, clientVersionGate<SyncEnv>(opts.minClientVersion ?? MIN_CLIENT_VERSION));
    r.use(path, requireSession(runtime));
    // Managers and admins only (their highest role); the report's own site is checked per call.
    r.use(path, async (c, next) => {
      if (!roleAtLeast(c.get("session").role, "manager")) {
        return c.json({ error: "forbidden" }, 403);
      }
      await next();
    });
  }
  const store = () => runtime.authority.store;
  const ipOf = (c: Context): string | null => opts.clientIp?.(c) ?? null;
  const audit = (
    c: Context<SyncEnv>,
    what: Parameters<SyncRuntime["audit"]>[0]["what"],
    detail: Record<string, unknown>,
  ) => {
    const session = c.get("session");
    runtime.audit({ who: session.person_id, what, node: session.node_id, ip: ipOf(c), detail });
  };

  const reportState = (id: string): EditableLike | null => {
    const s = store().get("saved_report", id);
    return s?.cls === "editable" ? s : null;
  };
  /** Whether the caller may see and change the schedules of this report. */
  const mayManage = (personId: string, report: EditableLike | null): boolean =>
    report !== null &&
    !report.fields.deleted_at &&
    mayReadReport(store(), personId, report) &&
    leadsAt(actorOf(store(), personId), text(report.fields, "site_id"));
  const personName = (id: string): string => {
    const s = store().get("person", id);
    return s?.cls === "editable" ? (text(s.fields, "name") ?? "") : "";
  };
  /** A recipient may get the report: a live manager or admin where it reads. */
  const allowed = (personId: string, siteId: string | null): boolean =>
    isLivePerson(store(), personId) && leadsAt(actorOf(store(), personId), siteId);

  const view = (row: ReportScheduleRow): ReportScheduleView => {
    const report = reportState(row.report_id);
    const siteId = text(report?.fields, "site_id");
    const last = lastSending(runtime.db, row.id);
    const runs = runtime.reportScheduler.runsOf(row);
    return {
      id: row.id,
      report_id: row.report_id,
      report_name: text(report?.fields, "name") ?? "",
      report_deleted: !report || Boolean(report.fields.deleted_at),
      site_id: siteId,
      frequency: row.frequency,
      weekday: row.weekday,
      month_day: row.month_day,
      minute: row.minute,
      timezone: row.timezone,
      recipients: row.recipients.map((id) => {
        const p = store().get("person", id);
        return {
          person_id: id,
          name: personName(id),
          has_email: p?.cls === "editable" && text(p.fields, "email") !== null,
          allowed: allowed(id, siteId),
        };
      }),
      created_by: row.created_by,
      created_by_name: personName(row.created_by),
      created_at: row.created_at,
      updated_at: row.updated_at,
      next_run: runs.next,
      last_due_at: last?.due_at ?? null,
      last_sent_at: last?.sent_at ?? null,
    };
  };

  /** The rule of a body (every field given), or the first bad field. */
  const ruleFrom = (
    body: Record<string, unknown>,
    current?: ReportScheduleRow,
  ): { rule: ReportScheduleRule } | { field: string } => {
    const frequency = body.frequency ?? current?.frequency;
    const monthly = frequency === "monthly";
    const pick = (key: "weekday" | "month_day"): unknown =>
      key in body ? body[key] : current && current.frequency === frequency ? current[key] : null;
    const rule = {
      frequency,
      weekday: monthly ? (body.weekday ?? null) : pick("weekday"),
      month_day: monthly ? pick("month_day") : (body.month_day ?? null),
      minute: body.minute ?? current?.minute,
      timezone: body.timezone ?? current?.timezone,
    };
    const problem = reportScheduleRuleProblem(rule);
    if (problem) return { field: problem };
    return { rule: rule as ReportScheduleRule };
  };

  /** The recipients of a body: `null` = not given; a refusal names the first one refused. */
  const recipientsFrom = (
    body: Record<string, unknown>,
    siteId: string | null,
  ): { ids: string[] | null } | { invalid: true } | { refused: string } => {
    if (!("recipients" in body)) return { ids: null };
    if (!isRecipientList(body.recipients)) return { invalid: true };
    for (const id of body.recipients) if (!allowed(id, siteId)) return { refused: id };
    return { ids: body.recipients };
  };

  r.get(base, (c) => {
    const me = c.get("session").person_id;
    const only = c.req.query("report");
    const schedules = scheduleRows(runtime.db)
      .filter((row) => (only ? row.report_id === only : true))
      .filter((row) => {
        const report = reportState(row.report_id);
        // A schedule of a deleted report stays listed to whoever made it, so it can be removed.
        if (report?.fields.deleted_at) return row.created_by === me;
        return mayManage(me, report);
      })
      .map(view);
    return c.json({ email: runtime.email.isOn() ? "on" : "off", schedules });
  });

  r.post(base, async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.report_id !== "string") {
      return c.json({ error: "invalid", detail: "report_id" }, 400);
    }
    const me = c.get("session").person_id;
    const report = reportState(body.report_id);
    if (!report || report.fields.deleted_at) return c.json({ error: "report_not_found" }, 404);
    if (!mayManage(me, report)) return c.json({ error: "forbidden" }, 403);
    if (
      body.frequency !== undefined &&
      !(REPORT_SCHEDULE_FREQUENCIES as readonly unknown[]).includes(body.frequency)
    ) {
      return c.json({ error: "invalid", detail: "frequency" }, 400);
    }
    const parsed = ruleFrom(body);
    if ("field" in parsed) return c.json({ error: "invalid", detail: parsed.field }, 400);
    const siteId = text(report.fields, "site_id");
    const recipients = recipientsFrom(body, siteId);
    if ("invalid" in recipients) return c.json({ error: "invalid", detail: "recipients" }, 400);
    if ("refused" in recipients) {
      return c.json({ error: "recipient_not_allowed", person_id: recipients.refused }, 409);
    }
    if (recipients.ids === null) return c.json({ error: "invalid", detail: "recipients" }, 400);
    const ids = recipients.ids;
    const count = scheduleRows(runtime.db).filter((row) => row.report_id === report.entity_id);
    if (count.length >= REPORT_SCHEDULES_PER_REPORT) {
      return c.json({ error: "too_many_schedules", max: REPORT_SCHEDULES_PER_REPORT }, 409);
    }
    const now = runtime.now();
    const id = ulid(now);
    const { rule } = parsed;
    runtime.db.run(
      `INSERT INTO report_schedule (id, report_id, frequency, weekday, month_day, minute, timezone,
         recipients, created_by, created_at, updated_at)
       VALUES ($id, $report, $frequency, $weekday, $month_day, $minute, $timezone, $recipients,
         $by, $now, $now)`,
      {
        id,
        report: report.entity_id,
        frequency: rule.frequency,
        weekday: rule.weekday,
        month_day: rule.month_day,
        minute: rule.minute,
        timezone: rule.timezone,
        recipients: JSON.stringify(ids),
        by: me,
        now,
      },
    );
    audit(c, "report_schedule_created", {
      schedule_id: id,
      report_id: report.entity_id,
      recipients: ids.length,
    });
    const row = scheduleRow(runtime.db, id);
    return c.json({ schedule: row ? view(row) : null }, 201);
  });

  r.patch(`${base}/:id`, async (c) => {
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid", detail: "body" }, 400);
    const me = c.get("session").person_id;
    const row = scheduleRow(runtime.db, c.req.param("id"));
    if (!row) return c.json({ error: "schedule_not_found" }, 404);
    const report = reportState(row.report_id);
    if (!mayManage(me, report) || !report) return c.json({ error: "forbidden" }, 403);
    if (
      body.frequency !== undefined &&
      !(REPORT_SCHEDULE_FREQUENCIES as readonly unknown[]).includes(body.frequency)
    ) {
      return c.json({ error: "invalid", detail: "frequency" }, 400);
    }
    const parsed = ruleFrom(body, row);
    if ("field" in parsed) return c.json({ error: "invalid", detail: parsed.field }, 400);
    const recipients = recipientsFrom(body, text(report.fields, "site_id"));
    if ("invalid" in recipients) return c.json({ error: "invalid", detail: "recipients" }, 400);
    if ("refused" in recipients) {
      return c.json({ error: "recipient_not_allowed", person_id: recipients.refused }, 409);
    }
    const { rule } = parsed;
    runtime.db.run(
      `UPDATE report_schedule SET frequency = $frequency, weekday = $weekday,
         month_day = $month_day, minute = $minute, timezone = $timezone,
         recipients = $recipients, updated_at = $now WHERE id = $id`,
      {
        id: row.id,
        frequency: rule.frequency,
        weekday: rule.weekday,
        month_day: rule.month_day,
        minute: rule.minute,
        timezone: rule.timezone,
        recipients: JSON.stringify(recipients.ids ?? row.recipients),
        now: runtime.now(),
      },
    );
    audit(c, "report_schedule_updated", { schedule_id: row.id, report_id: row.report_id });
    const updated = scheduleRow(runtime.db, row.id);
    return c.json({ schedule: updated ? view(updated) : null });
  });

  r.delete(`${base}/:id`, (c) => {
    const me = c.get("session").person_id;
    const row = scheduleRow(runtime.db, c.req.param("id"));
    if (!row) return c.json({ error: "schedule_not_found" }, 404);
    const report = reportState(row.report_id);
    const gone = !report || Boolean(report.fields.deleted_at);
    if (
      gone ? row.created_by !== me && c.get("session").role !== "admin" : !mayManage(me, report)
    ) {
      return c.json({ error: "forbidden" }, 403);
    }
    runtime.db.transaction(() => {
      runtime.db.run("DELETE FROM report_sending WHERE schedule_id = $id", { id: row.id });
      runtime.db.run("DELETE FROM report_schedule WHERE id = $id", { id: row.id });
    });
    audit(c, "report_schedule_deleted", { schedule_id: row.id, report_id: row.report_id });
    return c.body(null, 204);
  });

  r.post(`${base}/:id/copy`, async (c) => {
    const me = c.get("session").person_id;
    const row = scheduleRow(runtime.db, c.req.param("id"));
    if (!row) return c.json({ error: "schedule_not_found" }, 404);
    const report = reportState(row.report_id);
    if (!mayManage(me, report)) return c.json({ error: "forbidden" }, 403);
    const res = await runtime.reportScheduler.sendCopy(row, me);
    if (!res.ok) return c.json({ error: res.error }, 409);
    audit(c, "report_schedule_copy_sent", { schedule_id: row.id, report_id: row.report_id });
    return c.json({ to: res.to });
  });

  app.route("/", r);
}
