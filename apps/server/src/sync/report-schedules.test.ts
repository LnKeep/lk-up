// Contracts §91.3: saved reports mailed on a schedule. The endpoints (managers and admins who can
// read the report, recipients managers and admins where it reads, every field checked); the sweep
// on the digest's clock — a run is mailed once to each recipient with the table PDF and the
// builder's CSV in their own language, again never: not by a second sweep, a restart or a second
// runner; nothing while email is off (and the run is not spent then); a run older than a day is
// skipped; a report over every site covers only the sites where the recipient leads, `me` is the
// recipient; a copy now goes to the caller only. Properties: a sending's id is fixed by the
// schedule and the run and never shared by two of them; over random sweeps each run is claimed at
// most once and every run a sweep sees within its window is claimed.

import {
  dueRun,
  normalizeReportSpec,
  previousRun,
  type ReportScheduleRule,
  type ReportSpec,
  runReport,
  ulid,
} from "@lkup/schema";
import { testkit } from "@lkup/sync";
import fc from "fast-check";
import { unzlibSync } from "fflate";
import { PDFArray, PDFDocument, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { afterEach, describe, expect, it } from "vitest";
import type { Mailer, MailMessage } from "./email.ts";
import { kpiTiles, ReportScheduler, reportSendingId } from "./report-schedules.ts";
import type { InstanceWrite } from "./runtime.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";
import { Formats } from "./wo-pdf.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONE = "America/Los_Angeles";

/** Keeps the byte order mark (the default decoder drops it). */
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
});

const SMTP = {
  host: "smtp.plant.example",
  port: 587,
  security: "starttls" as const,
  user: null,
  from_address: "cmms@plant.example",
  from_name: null,
};

function create(entity: string, payload: Record<string, unknown>, at: number): InstanceWrite {
  return {
    entity,
    entity_id: ulid(at),
    kind: "create",
    payload: { created_at: at, updated_at: at, ...payload },
  };
}

function update(
  entity: string,
  id: string,
  payload: Record<string, unknown>,
  at: number,
): InstanceWrite {
  return { entity, entity_id: id, kind: "update", payload: { ...payload, updated_at: at } };
}

async function seed(s: TestServer, writes: InstanceWrite[]): Promise<void> {
  const res = await s.runtime.instanceOps(writes);
  expect(res.rejected).toEqual([]);
  s.clock.advance(1000);
}

interface World {
  s: TestServer;
  sent: MailMessage[];
  admin: TestClient;
  adminId: string;
  mia: TestClient;
  tom: TestClient;
  site: string;
  siteB: string;
  /** Mia's saved report of the main site: work orders by type. */
  report: string;
  /** Mia's report over every site: work orders by site. */
  everywhere: string;
}

const spec = (raw: Partial<ReportSpec>): ReportSpec =>
  normalizeReportSpec({ period: { kind: "all" }, ...raw });

/** Mia (manager at the main site, technician at B, Spanish), Tom (technician), the admin. */
async function world(): Promise<World> {
  const sent: MailMessage[] = [];
  const mailer = (): Mailer => ({
    async send(message) {
      sent.push(message as MailMessage);
    },
    close() {},
  });
  const s = await createTestServer({
    clock: new testkit.ManualClock(T0),
    emailMailer: mailer,
    publicUrl: "https://cmms.plant.example",
  });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const b = create(
    "site",
    { org_id: org, name: "Plant B", timezone: "UTC", locale: "en-US", currency: "USD" },
    T0,
  );
  await seed(s, [b]);
  const miaInvite = await inviteFor(admin, "Mia Manager", "manager", site);
  const tomInvite = await inviteFor(admin, "Tom Tech", "technician", site);
  await seed(s, [
    create(
      "membership",
      { person_id: miaInvite.person_id, site_id: b.entity_id, role: "technician" },
      s.clock.now(),
    ),
    update("person", admin.person_id, { email: "ada@plant.example" }, s.clock.now()),
    update(
      "person",
      miaInvite.person_id,
      { email: "mia@plant.example", locale: "es" },
      s.clock.now(),
    ),
    update("person", tomInvite.person_id, { email: "tom@plant.example" }, s.clock.now()),
  ]);
  const mia = await pairClient(s, miaInvite.code, "phone", "mia phone");
  const tom = await pairClient(s, tomInvite.code, "phone", "tom phone");
  const t = s.clock.now();
  await seed(s, [
    create("work_order", { site_id: site, title: "Belt", type: "corrective" }, t),
    create("work_order", { site_id: site, title: "Grease", type: "preventive" }, t + 1),
    create(
      "work_order",
      { site_id: site, title: "Mine", type: "corrective", assignee_id: miaInvite.person_id },
      t + 2,
    ),
    create("work_order", { site_id: b.entity_id, title: "B job", type: "inspection" }, t + 3),
  ]);
  const report = create(
    "saved_report",
    {
      person_id: mia.person_id,
      site_id: site,
      shared: false,
      name: "Work by type",
      spec: spec({ dataset: "work_orders", group: ["type"], chart: "bar" }),
    },
    s.clock.now(),
  );
  const everywhere = create(
    "saved_report",
    {
      person_id: mia.person_id,
      site_id: null,
      shared: true,
      name: "My work everywhere",
      spec: spec({ dataset: "work_orders", query: "assignee=me", group: ["site"] }),
    },
    s.clock.now() + 1,
  );
  await seed(s, [report, everywhere]);
  return {
    s,
    sent,
    admin,
    adminId: admin.person_id,
    mia,
    tom,
    site,
    siteB: b.entity_id,
    report: report.entity_id,
    everywhere: everywhere.entity_id,
  };
}

const call = (client: TestClient, path: string, method: string, body?: unknown) =>
  client.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

/** Weekly on Monday at 07:00 Los Angeles. */
const MONDAY_7 = { frequency: "weekly", weekday: 1, minute: 420, timezone: ZONE };
/**
 * A Monday 07:00 in Los Angeles at least two days ahead of the real clock, in a stretch of 17 days
 * without a clock change. The clients write on the real clock and the server refuses an op ahead
 * of its own clock by more than the drift (hlc_drift), so a fixed date breaks once the real clock
 * passes it; the stretch keeps «a week later» exactly 7 × 24 h.
 */
function mondaySevenInLosAngeles(): number {
  const local = (t: number) =>
    Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: ZONE,
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
        hourCycle: "h23",
      })
        .formatToParts(t)
        .map((p) => [p.type, p.value]),
    );
  // Five days ahead of the real clock, so that T0 (four days before the run) is still ahead of it.
  const start = new Date(Date.now() + 5 * DAY);
  for (let d = 0; d < 400; d++) {
    for (const utcHour of [14, 15]) {
      const t = Date.UTC(
        start.getUTCFullYear(),
        start.getUTCMonth(),
        start.getUTCDate() + d,
        utcHour,
      );
      const p = local(t);
      // the same local hour 17 days later at the same UTC hour: no clock change in between
      const sameOffset = Number(local(t + 17 * DAY).hour) === Number(p.hour);
      if (p.weekday === "Mon" && Number(p.hour) === 7 && Number(p.minute) === 0 && sameOffset)
        return t;
    }
  }
  throw new Error("no Monday 07:00 in Los Angeles found");
}
const RUN_1 = mondaySevenInLosAngeles();
/**
 * The test server's clock at the start: a Thursday 07:00 in Los Angeles, four days before RUN_1 and so
 * ahead of the real clock (the clients write on the real clock; the server refuses an op ahead of its own
 * clock by more than the drift). The server computes the schedule's first run from it: the Monday RUN_1.
 */
const T0 = RUN_1 - 4 * DAY;
/** The date the run's file names carry (UTC, an hour after the run). */
const RUN_1_DAY = new Date(RUN_1 + HOUR).toISOString().slice(0, 10);

/** The Helvetica strings a PDF draws (pdf-lib writes them as hex `Tj`), in drawing order. */
async function pdfStrings(bytes: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
      .map((ref) => (ref instanceof PDFRef ? doc.context.lookup(ref) : ref))
      .filter((x): x is PDFRawStream => x instanceof PDFRawStream);
    for (const stream of streams) {
      const filter = stream.dict.get(PDFName.of("Filter"));
      const data =
        filter === PDFName.of("FlateDecode") ? unzlibSync(stream.contents) : stream.contents;
      for (const m of new TextDecoder("latin1").decode(data).matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
        const hex = m[1] ?? "";
        let text = "";
        for (let i = 0; i < hex.length; i += 2)
          text += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
        out.push(text);
      }
    }
  }
  return out;
}

async function sweep(w: World, scheduler?: ReportScheduler): Promise<number> {
  const n = await (scheduler ?? w.s.runtime.reportScheduler).run();
  await w.s.runtime.email.idle();
  return n;
}

function sendings(s: TestServer): number {
  return s.runtime.db.get<{ n: number }>("SELECT count(*) AS n FROM report_sending")?.n ?? 0;
}

describe("the schedule endpoints (contracts §91.3)", () => {
  it("a manager schedules a report she can read for managers and admins; every field is checked", async () => {
    const w = await world();
    // email off: the list says so (the form tells the person nothing will be sent)
    const empty = await call(w.mia, "/api/report-schedules", "GET");
    expect(await empty.json()).toEqual({ email: "off", schedules: [] });

    const body = { report_id: w.report, ...MONDAY_7, recipients: [w.mia.person_id, w.adminId] };
    const made = await call(w.mia, "/api/report-schedules", "POST", body);
    expect(made.status).toBe(201);
    const { schedule } = (await made.json()) as { schedule: Record<string, unknown> };
    expect(schedule).toMatchObject({
      report_id: w.report,
      report_name: "Work by type",
      report_deleted: false,
      site_id: w.site,
      frequency: "weekly",
      weekday: 1,
      month_day: null,
      minute: 420,
      timezone: ZONE,
      created_by: w.mia.person_id,
      created_by_name: "Mia Manager",
      next_run: RUN_1,
      last_sent_at: null,
    });
    expect(schedule.recipients).toEqual([
      { person_id: w.mia.person_id, name: "Mia Manager", has_email: true, allowed: true },
      { person_id: w.adminId, name: expect.any(String), has_email: true, allowed: true },
    ]);

    const bad = async (patch: Record<string, unknown>, detail: string) => {
      const res = await call(w.mia, "/api/report-schedules", "POST", { ...body, ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid", detail });
    };
    await bad({ frequency: "daily" }, "frequency");
    await bad({ weekday: 8 }, "weekday");
    await bad({ frequency: "monthly" }, "month_day");
    await bad({ frequency: "monthly", month_day: 29 }, "month_day");
    await bad({ minute: 1440 }, "minute");
    await bad({ timezone: "Mars/Base" }, "timezone");
    await bad({ recipients: [] }, "recipients");
    await bad({ recipients: [w.adminId, w.adminId] }, "recipients");
    // a technician is not a recipient
    const tech = await call(w.mia, "/api/report-schedules", "POST", {
      ...body,
      recipients: [w.tom.person_id],
    });
    expect(tech.status).toBe(409);
    expect(await tech.json()).toEqual({
      error: "recipient_not_allowed",
      person_id: w.tom.person_id,
    });
    // a technician calls nothing; the admin cannot read Mia's private report
    expect((await call(w.tom, "/api/report-schedules", "GET")).status).toBe(403);
    expect((await call(w.tom, "/api/report-schedules", "POST", body)).status).toBe(403);
    expect((await call(w.admin, "/api/report-schedules", "POST", body)).status).toBe(403);
    expect(
      ((await (await call(w.admin, "/api/report-schedules", "GET")).json()) as { schedules: [] })
        .schedules,
    ).toEqual([]);
    expect(
      (await call(w.mia, "/api/report-schedules", "POST", { ...body, report_id: ulid() })).status,
    ).toBe(404);

    // monthly on the 1st at 06:30 for Mia alone
    const id = schedule.id as string;
    // the first run is computed from the server's clock: pin it to a day before the change of
    // 2026-11-01 so the DST case does not depend on the day the test runs, then put it back
    const clockBefore = w.s.clock.now();
    w.s.clock.set(Date.UTC(2026, 9, 20, 12));
    const patched = await call(w.mia, `/api/report-schedules/${id}`, "PATCH", {
      frequency: "monthly",
      month_day: 1,
      minute: 390,
      recipients: [w.mia.person_id],
    });
    w.s.clock.set(clockBefore);
    expect(patched.status).toBe(200);
    const after = ((await patched.json()) as { schedule: Record<string, unknown> }).schedule;
    expect(after).toMatchObject({ frequency: "monthly", weekday: null, month_day: 1, minute: 390 });
    // 2026-11-01 is the day Los Angeles goes back to PST: 06:30 PST
    expect(after.next_run).toBe(Date.UTC(2026, 10, 1, 14, 30));
    expect((await call(w.tom, `/api/report-schedules/${id}`, "DELETE")).status).toBe(403);
    expect((await call(w.mia, `/api/report-schedules/${id}`, "DELETE")).status).toBe(204);
    expect((await call(w.mia, `/api/report-schedules/${id}`, "DELETE")).status).toBe(404);

    const audit = (await (await call(w.admin, "/api/admin/audit", "GET")).json()) as {
      events: Array<{ what: string }>;
    };
    expect(audit.events.map((e) => e.what).filter((what) => what.startsWith("report_"))).toEqual(
      expect.arrayContaining([
        "report_schedule_created",
        "report_schedule_updated",
        "report_schedule_deleted",
      ]),
    );
  }, 30_000);
});

describe("the sweep (contracts §91.3)", () => {
  it("mails a run once to each recipient with the PDF and the CSV in their language — never twice", async () => {
    const w = await world();
    const made = await call(w.mia, "/api/report-schedules", "POST", {
      report_id: w.report,
      ...MONDAY_7,
      recipients: [w.mia.person_id, w.adminId],
    });
    expect(made.status).toBe(201);

    // before the run: nothing
    expect(await sweep(w)).toBe(0);
    // the run comes while email is off: nothing, and the run is not spent
    w.s.clock.set(RUN_1 + 5 * 60_000);
    expect(await sweep(w)).toBe(0);
    expect(sendings(w.s)).toBe(0);
    // email on an hour later (within the day): the run goes now
    w.s.runtime.email.saveSettings(SMTP);
    w.s.clock.set(RUN_1 + HOUR);
    expect(await sweep(w)).toBe(2);
    expect(w.sent.map((m) => m.to).sort()).toEqual(["ada@plant.example", "mia@plant.example"]);
    const mia = w.sent.find((m) => m.to === "mia@plant.example") as MailMessage;
    const ada = w.sent.find((m) => m.to === "ada@plant.example") as MailMessage;
    expect(ada.subject).toBe("Report: Work by type");
    expect(mia.subject).toBe("Informe: Work by type");
    expect(ada.text).toContain("Your scheduled report «Work by type» (All time) is attached");
    expect(ada.text).toContain(`https://cmms.plant.example/reports/saved/${w.report}`);
    expect(ada.text).toContain("Mia Manager set this report to be sent to you.");
    expect(mia.text).toContain("Su informe programado «Work by type» (Todo el tiempo)");
    const names = (m: MailMessage) => (m.attachments ?? []).map((a) => a.filename);
    expect(names(ada)).toEqual([
      `lkup-report-work-by-type-all-time-${RUN_1_DAY}.pdf`,
      `lkup-report-work-by-type-all-time-${RUN_1_DAY}.csv`,
    ]);
    const [pdf, csv] = ada.attachments ?? [];
    expect(pdf?.contentType).toBe("application/pdf");
    expect(UTF8.decode(pdf?.content.slice(0, 5))).toBe("%PDF-");
    // contracts §135.7: a bar report's PDF carries its chart — the categories drawn twice (the
    // chart's axis and the table), the measure over the value axis
    const drawn = await pdfStrings(pdf?.content as Uint8Array);
    expect(drawn.filter((t) => t === "Corrective").length).toBe(2);
    expect(drawn.filter((t) => t === "Work orders").length).toBeGreaterThanOrEqual(2);
    // contracts §135.8: all time has no period before, so no KPI strip
    expect(drawn).not.toContain("This period");
    // the builder's CSV: a BOM, CRLF, the type in words, the counts, the total last
    expect(UTF8.decode(csv?.content)).toBe(
      "﻿Type,Work orders\r\nCorrective,2\r\nPreventive,1\r\nTotal,3\r\n",
    );
    const miaCsv = UTF8.decode(mia.attachments?.[1]?.content);
    expect(miaCsv).toBe("﻿Tipo,Órdenes de trabajo\r\nCorrectiva,2\r\nPreventiva,1\r\nTotal,3\r\n");
    expect(sendings(w.s)).toBe(1);

    // a second sweep, a second runner on the same database, a restart: nothing again
    w.s.clock.advance(10 * 60_000);
    expect(await sweep(w)).toBe(0);
    const second = new ReportScheduler({
      db: () => w.s.runtime.db,
      store: () => w.s.runtime.authority.store,
      clock: w.s.clock,
      email: () => w.s.runtime.email,
      org: () => ({ name: "", currency: null, logo: null }),
      linkUrl: () => null,
    });
    expect(await sweep(w, second)).toBe(0);
    const reopened = await w.s.reopen();
    servers.push(reopened);
    reopened.clock.set(RUN_1 + 2 * HOUR);
    expect(await reopened.runtime.reportScheduler.run()).toBe(0);
    expect(sendings(reopened)).toBe(1);
    expect(w.sent).toHaveLength(2);

    // the next Monday's run goes; a run the server slept through for two days is skipped
    reopened.clock.set(RUN_1 + 7 * DAY + 60_000);
    const before = w.sent.length;
    expect(await reopened.runtime.reportScheduler.run()).toBe(2);
    await reopened.runtime.email.idle();
    expect(w.sent.length).toBe(before + 2);
    reopened.clock.set(RUN_1 + 16 * DAY);
    expect(await reopened.runtime.reportScheduler.run()).toBe(0);
    const list = (await (
      await reopened.app.request("/api/report-schedules", {
        headers: { Authorization: `Bearer ${w.mia.token}` },
      })
    ).json()) as { email: string; schedules: Array<Record<string, unknown>> };
    expect(list.email).toBe("on");
    expect(list.schedules[0]?.last_due_at).toBe(RUN_1 + 7 * DAY);
  }, 60_000);

  it("a report over every site covers the sites the recipient leads; me is the recipient; a copy goes to the caller", async () => {
    const w = await world();
    w.s.runtime.email.saveSettings(SMTP);
    const made = await call(w.mia, "/api/report-schedules", "POST", {
      report_id: w.everywhere,
      ...MONDAY_7,
      recipients: [w.mia.person_id, w.adminId],
    });
    expect(made.status).toBe(201);
    const { schedule } = (await made.json()) as { schedule: { id: string } };
    w.s.clock.set(RUN_1);
    expect(await sweep(w)).toBe(2);
    const csvOf = (to: string) =>
      UTF8.decode(w.sent.find((m) => m.to === to)?.attachments?.[1]?.content);
    // Mia: her own work order at the site she leads (B, where she is a technician, is left out)
    expect(csvOf("mia@plant.example")).toContain("Total,1\r\n");
    // the admin leads both sites and has no work order of their own
    expect(csvOf("ada@plant.example")).toBe("﻿Site,Work orders\r\nTotal,0\r\n");

    // a copy now: to the caller only, not a run
    const before = w.sent.length;
    const copy = await call(w.mia, `/api/report-schedules/${schedule.id}/copy`, "POST");
    expect(copy.status).toBe(200);
    expect(await copy.json()).toEqual({ to: "mia@plant.example" });
    await w.s.runtime.email.idle();
    expect(w.sent.slice(before).map((m) => m.to)).toEqual(["mia@plant.example"]);
    expect(w.sent.at(-1)?.text).toContain("Es una copia que pidió ahora");
    expect(sendings(w.s)).toBe(1);
    // email off: the copy says so
    w.s.runtime.email.clearSettings();
    const off = await call(w.mia, `/api/report-schedules/${schedule.id}/copy`, "POST");
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: "email_off" });
  }, 60_000);
});

describe("the sendings' ids (contracts §91.3)", () => {
  const ZONES = [
    "UTC",
    "America/New_York",
    "Europe/Berlin",
    "Australia/Lord_Howe",
    "Asia/Kathmandu",
  ];
  const rule = fc.record({
    frequency: fc.constantFrom("weekly" as const, "monthly" as const),
    weekday: fc.integer({ min: 1, max: 7 }),
    month_day: fc.integer({ min: 1, max: 28 }),
    minute: fc.integer({ min: 0, max: 1439 }),
    timezone: fc.constantFrom(...ZONES),
  });
  const ruleOf = (r: {
    frequency: "weekly" | "monthly";
    weekday: number;
    month_day: number;
    minute: number;
    timezone: string;
  }): ReportScheduleRule =>
    r.frequency === "weekly" ? { ...r, month_day: null } : { ...r, weekday: null };

  it("an id is fixed by the schedule and the run; two runs or two schedules never share one", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom("S1", "S2", "S3"), fc.integer({ min: 0, max: 2e12 })), {
          minLength: 1,
          maxLength: 40,
        }),
        (pairs) => {
          const ids = new Map<string, string>();
          for (const [schedule, due] of pairs) {
            const id = reportSendingId(schedule, due);
            expect(reportSendingId(schedule, due)).toBe(id);
            const key = `${schedule}|${due}`;
            const seen = [...ids.entries()].find(([, v]) => v === id);
            if (seen) expect(seen[0]).toBe(key);
            ids.set(key, id);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("over random sweeps a run is claimed at most once, and every run a sweep sees in time is claimed", () => {
    fc.assert(
      fc.property(
        rule,
        fc.integer({ min: Date.UTC(2025, 0, 1), max: Date.UTC(2030, 0, 1) }),
        fc.array(fc.integer({ min: 1, max: 3 * DAY }), { minLength: 1, maxLength: 60 }),
        (r, since, gaps) => {
          const s = ruleOf(r);
          const claimed = new Set<string>();
          const mailed: number[] = [];
          let now = since;
          for (const gap of gaps) {
            now += gap;
            const due = dueRun(s, since, now);
            if (due === null) continue;
            const id = reportSendingId("S", due);
            if (claimed.has(id)) continue; // INSERT OR IGNORE: already claimed
            claimed.add(id);
            mailed.push(due);
          }
          // never twice
          expect(new Set(mailed).size).toBe(mailed.length);
          // every run a sweep saw within its window was mailed
          now = since;
          for (const gap of gaps) {
            now += gap;
            const prev = previousRun(s, now);
            if (prev !== null && prev >= since && now - prev <= DAY) {
              expect(mailed).toContain(prev);
            }
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("the KPI strip of a mailed report (contracts §135.8)", () => {
  it("this period, the one before, the change with its percentage, the records", () => {
    const metric = { op: "sum" as const, field: "minutes" as const };
    const fact = (minutes: number) => ({
      site_id: "S1",
      at: Date.UTC(2026, 8, 1),
      dims: {},
      values: { minutes },
    });
    const now = runReport([fact(90), fact(90)], [], metric, () => "UTC");
    const before = runReport([fact(120)], [], metric, () => "UTC");
    const formats = new Formats("en", "en-US", "UTC", "USD");
    expect(kpiTiles("en", metric, now, before, formats)).toEqual([
      { label: "This period", value: "3 h" },
      { label: "Previous period", value: "2 h" },
      { label: "Change", value: "+1 h (+50%)" },
      { label: "Records", value: "2", note: "1 in the period before" },
    ]);
    const es = kpiTiles("es", metric, before, now, new Formats("es", "es-MX", "UTC", "MXN"));
    expect(es.map((k) => k.label)).toEqual([
      "Este período",
      "Período anterior",
      "Cambio",
      "Registros",
    ]);
    expect(es[2]?.value).toBe("-1 h (-33%)");
  });
});
