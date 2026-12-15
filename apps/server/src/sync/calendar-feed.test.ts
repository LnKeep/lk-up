// Contracts §158: the calendar link. The iCalendar writer (CRLF, folding at 75 octets without
// splitting a character, escaping, DATE and UTC values); the feed over a seeded plant (mine only,
// open work only, the 90-day window in the site's zone, planned PM and its hand-over to the
// generated order, nothing private in the body, a link only with a known address, the person's
// language); the routes (issue shows the address once, re-issue and revoke, the 404 for every
// refusal, a token of any other scope refused on the feed and a calendar token refused everywhere
// else, the limits, the audit rows).

import { instantOf, ulid } from "@lkup/schema";
import { testkit } from "@lkup/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, DAY, rec, seed, T0, tokenFor } from "./api-testkit.ts";
import { calendarTokensOf } from "./api-tokens.ts";
import { buildCalendarFeed, shiftDate } from "./calendar-feed.ts";
import { icsDate, icsFold, icsText, icsUtc, writeCalendar } from "./ics.ts";
import { siteClock } from "./notify-rules.ts";
import { pmWorkOrderId } from "./pm.ts";
import { pinSignIn, stationServers, stationWorld } from "./station-testkit.ts";
import {
  createTestServer,
  FIRST_INVITE,
  inviteFor,
  mainSiteId,
  pairClient,
  type TestClient,
  type TestServer,
} from "./testkit.ts";

const ZONE = "America/Los_Angeles";
const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    await s.runtime.pm.settled();
    s.destroy();
  }
  for (const s of stationServers.splice(0)) s.destroy();
});

// ----- a small reader of the document: unfold, then split into events ----------------------------

interface Parsed {
  head: string[];
  events: Array<Map<string, string>>;
  raw: string;
}

function parse(text: string): Parsed {
  expect(text.endsWith("\r\n")).toBe(true);
  const lines = text.slice(0, -2).split("\r\n");
  // every physical line is at most 75 octets
  for (const l of lines) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
  const unfolded: string[] = [];
  for (const l of lines) {
    if (l.startsWith(" ")) unfolded[unfolded.length - 1] += l.slice(1);
    else unfolded.push(l);
  }
  expect(unfolded[0]).toBe("BEGIN:VCALENDAR");
  expect(unfolded.at(-1)).toBe("END:VCALENDAR");
  const head: string[] = [];
  const events: Array<Map<string, string>> = [];
  let current: Map<string, string> | null = null;
  for (const l of unfolded.slice(1, -1)) {
    if (l === "BEGIN:VEVENT") current = new Map();
    else if (l === "END:VEVENT") {
      if (current) events.push(current);
      current = null;
    } else if (current) {
      const colon = l.indexOf(":");
      current.set(l.slice(0, colon).split(";")[0] ?? "", l.slice(colon + 1));
    } else head.push(l);
  }
  expect(current).toBeNull();
  return { head, events, raw: text };
}

const unesc = (v: string): string => v.replace(/\\n/g, "\n").replace(/\\([\\;,])/g, "$1");

// ----- the writer ----------------------------------------------------------------------------

describe("the iCalendar writer (contracts §158.6)", () => {
  it("escapes backslash, semicolon, comma and line breaks in text; a bare CR cannot end a line", () => {
    expect(icsText("a, b; c\\d")).toBe("a\\, b\\; c\\\\d");
    expect(icsText("one\ntwo\r\nthree\rfour")).toBe("one\\ntwo\\nthree\\nfour");
    expect(icsText("plain")).toBe("plain");
  });

  it("folds at 75 octets, cuts between characters, and unfolds to the original", () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const encoder = new TextEncoder();
    for (const unit of ["a", "é", "—", "😀"]) {
      const line = `SUMMARY:${unit.repeat(120)}`;
      const folded = icsFold(line);
      const physical = folded.split("\r\n");
      expect(physical.length).toBeGreaterThan(1);
      for (const [i, p] of physical.entries()) {
        const bytes = encoder.encode(p);
        expect(bytes.length, `${unit} line ${i}`).toBeLessThanOrEqual(75);
        // a fatal decoder throws on a split character
        expect(() => decoder.decode(bytes)).not.toThrow();
        if (i > 0) expect(p.startsWith(" ")).toBe(true);
      }
      expect(physical.map((p, i) => (i > 0 ? p.slice(1) : p)).join("")).toBe(line);
    }
    expect(icsFold("SHORT:x")).toBe("SHORT:x");
    // exactly 75 octets stays one line, 76 folds
    expect(icsFold(`X:${"a".repeat(73)}`)).not.toContain("\r\n");
    expect(icsFold(`X:${"a".repeat(74)}`)).toContain("\r\n");
  });

  it("writes CRLF everywhere, ends with CRLF, and formats dates and UTC instants", () => {
    const text = writeCalendar({
      props: [{ name: "PRODID", value: "-//x//EN" }],
      events: [
        {
          uid: "u1@lkup",
          props: [
            { name: "DTSTART", params: ";VALUE=DATE", value: icsDate("2026-11-05") },
            { name: "DTSTAMP", value: icsUtc(Date.UTC(2026, 10, 5, 8, 9, 10, 123)) },
          ],
        },
      ],
    });
    expect(text).toBe(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//x//EN",
        "BEGIN:VEVENT",
        "UID:u1@lkup",
        "DTSTART;VALUE=DATE:20261105",
        "DTSTAMP:20261105T080910Z",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
    expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("shiftDate walks the calendar over month and year ends", () => {
    expect(shiftDate("2026-10-31", 1)).toBe("2026-11-01");
    expect(shiftDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDate("2027-03-01", -1)).toBe("2027-02-28");
  });
});

// ----- the feed ------------------------------------------------------------------------------

/** The end of `date` in `zone`: what the work order form writes for a due day (contracts §20). */
function endOfDay(date: string, zone = ZONE): number {
  const [y, mo, d] = date.split("-").map(Number);
  return instantOf({ y: y ?? 1970, mo: mo ?? 1, d: d ?? 1, h: 23, mi: 59, s: 59, ms: 999 }, zone);
}

interface Plant {
  s: TestServer;
  site: string;
  siteB: string;
  tom: string;
  olga: string;
  vic: string;
  asset: string;
  /** Today in the site's zone. */
  today: string;
  day(n: number): string;
}

async function plant(opts: { publicUrl?: string } = {}): Promise<Plant> {
  const s = await createTestServer({
    clock: new testkit.ManualClock(T0),
    timezone: ZONE,
    publicUrl: opts.publicUrl,
  });
  servers.push(s);
  const site = mainSiteId(s);
  const org = [...s.runtime.authority.store.scan("org")][0]?.entity_id ?? "";
  const siteBw = rec(
    "site",
    { org_id: org, name: "Plant B", timezone: "Asia/Tokyo", locale: "en-US", currency: "USD" },
    s.clock.now(),
  );
  await seed(s, [siteBw]);
  const person = async (name: string, role: "viewer" | "operator" | "technician", at = site) => {
    const res = await s.runtime.createPerson({ name, role, site_id: at });
    if ("ok" in res) throw new Error(res.error);
    return res.person_id;
  };
  const tom = await person("Tom Tech", "technician");
  const olga = await person("Olga Operator", "operator");
  const vic = await person("Vic Viewer", "viewer");
  const press = rec(
    "asset",
    { site_id: site, name: "Press, line 1", code: "A-0042" },
    s.clock.now(),
  );
  await seed(s, [press]);
  s.clock.advance(1000);
  const today = siteClock(s.clock.now(), ZONE).date;
  return {
    s,
    site,
    siteB: siteBw.entity_id,
    tom,
    olga,
    vic,
    asset: press.entity_id,
    today,
    day: (n) => shiftDate(today, n),
  };
}

async function order(p: Plant, fields: Record<string, unknown>): Promise<string> {
  const w = rec(
    "work_order",
    { site_id: p.site, title: "Fix", priority: "medium", ...fields },
    p.s.clock.now(),
  );
  await seed(p.s, [w]);
  return w.entity_id;
}

/** Moves an order along the allowed path to `done` (then `closed`). */
async function finish(p: Plant, id: string, to: "done" | "closed"): Promise<void> {
  const step = async (payload: Record<string, unknown>) => {
    p.s.clock.advance(5);
    await seed(p.s, [rec("work_order", payload, p.s.clock.now(), "update", id)]);
  };
  await step({ status: "in_progress" });
  await step({ status: "done", closed_at: p.s.clock.now() });
  if (to === "closed") await step({ status: "closed" });
}

const feed = (p: Plant, who: string): Parsed => {
  const text = buildCalendarFeed(p.s.runtime, who, p.s.clock.now());
  expect(text).not.toBeNull();
  return parse(text ?? "");
};
const uids = (f: Parsed): string[] => f.events.map((e) => e.get("UID") ?? "");

describe("what the feed holds (contracts §158.4)", () => {
  it("holds the person's own open work with a due day in [today − 7, today + 90], and nothing else", async () => {
    const p = await plant();
    const mine = async (n: number, fields: Record<string, unknown> = {}) =>
      order(p, { assignee_id: p.tom, due_at: endOfDay(p.day(n)), ...fields });
    const inIds = {
      soon: await mine(3, { title: "Soon", status: "open" }),
      busy: await mine(60, { title: "Busy" }),
      last: await mine(90, { title: "Last day" }),
      back: await mine(-7, { title: "A week late" }),
    };
    const out = {
      far: await mine(91, { title: "Too far" }),
      older: await mine(-8, { title: "Too late" }),
      noDue: await order(p, { assignee_id: p.tom, title: "No date" }),
      others: await order(p, {
        assignee_id: p.olga,
        due_at: endOfDay(p.day(2)),
        title: "Olga's",
      }),
      nobody: await order(p, { due_at: endOfDay(p.day(2)), title: "Nobody's" }),
      helper: await order(p, {
        assignee_id: p.olga,
        helper_ids: [p.tom],
        due_at: endOfDay(p.day(2)),
        title: "Helped",
      }),
      gone: await mine(4, { title: "Deleted" }),
      done: await mine(5, { title: "Finished" }),
      closed: await mine(6, { title: "Closed" }),
    };
    // finished and removed orders
    await seed(p.s, [
      rec("work_order", { deleted_at: p.s.clock.now() }, p.s.clock.now(), "delete", out.gone),
    ]);
    await finish(p, out.done, "done");
    await finish(p, out.closed, "closed");
    // an order due in a site the person has no membership in is not readable by them
    const siteB = rec(
      "work_order",
      { site_id: p.siteB, title: "At B", assignee_id: p.tom, due_at: Date.now() + DAY },
      p.s.clock.now(),
    );
    await seed(p.s, [siteB]);

    const tom = feed(p, p.tom);
    expect(uids(tom).sort()).toEqual(
      Object.values(inIds)
        .map((id) => `${id}@lkup`)
        .sort(),
    );
    // sorted by day
    expect(tom.events.map((e) => e.get("DTSTART"))).toEqual(
      [...tom.events.map((e) => e.get("DTSTART"))].sort(),
    );
    // the other people's feeds hold their own
    expect(uids(feed(p, p.olga))).toEqual([`${out.others}@lkup`, `${out.helper}@lkup`].sort());
    expect(uids(feed(p, p.vic))).toEqual([]);
  });

  it("an order moves into the feed when assigned and out when done; a person with no order has an empty calendar", async () => {
    const p = await plant();
    const id = await order(p, { due_at: endOfDay(p.day(5)), title: "Floating" });
    expect(uids(feed(p, p.tom))).toEqual([]);
    p.s.clock.advance(5);
    await seed(p.s, [rec("work_order", { assignee_id: p.tom }, p.s.clock.now(), "update", id)]);
    expect(uids(feed(p, p.tom))).toEqual([`${id}@lkup`]);
    p.s.clock.advance(5);
    await seed(p.s, [rec("work_order", { status: "in_progress" }, p.s.clock.now(), "update", id)]);
    expect(uids(feed(p, p.tom))).toEqual([`${id}@lkup`]);
    p.s.clock.advance(5);
    await seed(p.s, [
      rec(
        "work_order",
        { status: "done", closed_at: p.s.clock.now() },
        p.s.clock.now(),
        "update",
        id,
      ),
    ]);
    expect(uids(feed(p, p.tom))).toEqual([]);
    // a person with no order still has a valid, empty calendar
    const empty = feed(p, p.vic);
    expect(empty.events).toEqual([]);
    expect(empty.head).toContain("X-WR-CALNAME:LineKeeper Up — LineKeeper Up");
  });
});

describe("the event (contracts §158.5–158.6)", () => {
  it("is an all-day event on the due day in the SITE's zone, with a stable UID and a summary of number, title and machine", async () => {
    const p = await plant();
    // 23:59:59.999 in Los Angeles is already the next day in UTC and in Tokyo
    const due = endOfDay(p.day(10));
    expect(new Date(due).toISOString().slice(0, 10)).toBe(p.day(11));
    const id = await order(p, {
      assignee_id: p.tom,
      due_at: due,
      title: 'Replace belt, drive; "cover"\nsecond line — ü',
      asset_id: p.asset,
      priority: "critical",
      type: "preventive",
    });
    const f = feed(p, p.tom);
    expect(f.events).toHaveLength(1);
    const e = f.events[0] as Map<string, string>;
    expect(e.get("UID")).toBe(`${id}@lkup`);
    expect(e.get("DTSTART")).toBe(icsDate(p.day(10)));
    expect(e.get("DTEND")).toBe(icsDate(p.day(11)));
    expect(f.raw).toContain(`DTSTART;VALUE=DATE:${icsDate(p.day(10))}\r\n`);
    // no zone to convert, no VTIMEZONE
    expect(f.raw).not.toContain("VTIMEZONE");
    expect(f.raw).not.toContain("TZID");
    // the summary: number is assigned by the authority, then title and machine; escaping round-trips
    const number = p.s.runtime.authority.store.get("work_order", id);
    const woNumber =
      number?.cls === "editable" && typeof number.fields.number === "string"
        ? number.fields.number
        : "";
    expect(unesc(e.get("SUMMARY") ?? "")).toBe(
      `${woNumber} Replace belt, drive; "cover"\nsecond line — ü — Press, line 1`.trim(),
    );
    expect(e.get("SUMMARY")).toContain("\\,");
    expect(e.get("SUMMARY")).toContain("\\;");
    expect(e.get("SUMMARY")).toContain("\\n");
    expect(unesc(e.get("DESCRIPTION") ?? "")).toBe(
      ["Priority: Critical", "Status: Open", "Machine: Press, line 1 (A-0042)"].join("\n"),
    );
    expect(e.get("PRIORITY")).toBe("1");
    expect(e.get("TRANSP")).toBe("TRANSPARENT");
    expect(e.get("CATEGORIES")).toBe("PM");
    // no address known: no link anywhere
    expect(f.raw).not.toContain("URL:");
    expect(f.raw).not.toContain("http");
    expect(f.head).toContain("PRODID:-//LineKeeper Up//Calendar link//EN");
    expect(f.head).toContain("X-WR-CALNAME:LineKeeper Up — LineKeeper Up");

    // the same instant gives the same document; a later one differs in DTSTAMP only
    const again = buildCalendarFeed(p.s.runtime, p.tom, p.s.clock.now());
    expect(again).toBe(f.raw);
    p.s.clock.advance(60_000);
    const later = buildCalendarFeed(p.s.runtime, p.tom, p.s.clock.now()) ?? "";
    expect(later.replace(/DTSTAMP:\S+/g, "")).toBe(f.raw.replace(/DTSTAMP:\S+/g, ""));
    expect(later).not.toBe(f.raw);
  });

  it("puts the record's address in DESCRIPTION and URL only when the server knows its address", async () => {
    const p = await plant({ publicUrl: "https://plant.example:8420/" });
    const id = await order(p, { assignee_id: p.tom, due_at: endOfDay(p.day(2)), title: "Linked" });
    const e = feed(p, p.tom).events[0] as Map<string, string>;
    expect(e.get("URL")).toBe(`https://plant.example:8420/work-orders/${id}`);
    expect(
      unesc(e.get("DESCRIPTION") ?? "")
        .split("\n")
        .at(-1),
    ).toBe(`https://plant.example:8420/work-orders/${id}`);
  });

  it("speaks the person's language and never carries the order's private fields", async () => {
    const p = await plant();
    await order(p, {
      assignee_id: p.tom,
      due_at: endOfDay(p.day(2)),
      title: "Visible title",
      description: "SECRET-DESCRIPTION",
      cause: "SECRET-CAUSE",
      action: "SECRET-ACTION",
      asset_id: p.asset,
      priority: "high",
    });
    const english = feed(p, p.tom);
    for (const word of ["SECRET-DESCRIPTION", "SECRET-CAUSE", "SECRET-ACTION"]) {
      expect(english.raw).not.toContain(word);
    }
    p.s.clock.advance(5);
    await seed(p.s, [rec("person", { locale: "es-MX" }, p.s.clock.now(), "update", p.tom)]);
    const spanish = feed(p, p.tom);
    const e = spanish.events[0] as Map<string, string>;
    expect(unesc(e.get("DESCRIPTION") ?? "")).toBe(
      ["Prioridad: Alta", "Estado: Abierta", "Máquina: Press, line 1 (A-0042)"].join("\n"),
    );
    expect(spanish.raw).not.toContain("SECRET");
    // and the line is folded and decoded without a damaged character
    expect(spanish.raw).toContain("Prioridad");
  });
});

describe("planned PM (contracts §158.4 item 2, §158.5)", () => {
  it("lists the schedule's dates in the window, hands a date over to its order, and skips the paused, unassigned and meter ones", async () => {
    const p = await plant();
    const start = endOfDay(p.day(10));
    const schedule = (fields: Record<string, unknown>) =>
      rec(
        "pm_schedule",
        {
          site_id: p.site,
          title: "Lubricate chain",
          interval_count: 1,
          interval_unit: "week",
          start_at: start,
          lead_days: 3,
          asset_id: p.asset,
          ...fields,
        },
        p.s.clock.now(),
      );
    const mine = schedule({ assignee_id: p.tom });
    const meter = rec(
      "meter",
      { site_id: p.site, asset_id: p.asset, name: "Run hours", unit: "h", kind: "counter" },
      p.s.clock.now(),
    );
    await seed(p.s, [meter]);
    await seed(p.s, [
      mine,
      schedule({ assignee_id: p.tom, active: false, title: "Paused" }),
      schedule({ assignee_id: p.olga, title: "Olga's" }),
      schedule({ title: "Nobody's" }),
      schedule({
        assignee_id: p.tom,
        mode: "meter",
        title: "By meter",
        meter_id: meter.entity_id,
        meter_interval: 100,
        meter_due: 100,
      }),
    ]);
    await p.s.runtime.pm.settled();
    const f = feed(p, p.tom);
    // days 10, 17, … 87: twelve in the 90-day window
    expect(f.events).toHaveLength(12);
    const first = f.events[0] as Map<string, string>;
    expect(first.get("DTSTART")).toBe(icsDate(p.day(10)));
    expect(first.get("UID")).toBe(`${pmWorkOrderId(mine.entity_id, start)}@lkup`);
    expect(unesc(first.get("SUMMARY") ?? "")).toBe("PM: Lubricate chain — Press, line 1");
    expect(unesc(first.get("DESCRIPTION") ?? "")).toContain("Status: Planned");
    expect(f.events.map((e) => e.get("DTSTART")).slice(0, 3)).toEqual([
      icsDate(p.day(10)),
      icsDate(p.day(17)),
      icsDate(p.day(24)),
    ]);
    expect(f.raw).not.toContain("Paused");
    expect(f.raw).not.toContain("By meter");
    // an operator does not read PM schedules (the matrix), so her assigned schedule gives her no planned date
    expect(uids(feed(p, p.olga))).toEqual([]);

    // the generator makes the first order inside its lead window: same UID, not a second event
    const wanted = uids(f)[0];
    p.s.clock.set(start - 2 * DAY);
    p.s.runtime.pm.trigger();
    await p.s.runtime.pm.settled();
    const order1 = p.s.runtime.authority.store.get(
      "work_order",
      pmWorkOrderId(mine.entity_id, start),
    );
    expect(order1?.cls).toBe("editable");
    const g = feed(p, p.tom);
    // the window moved 8 days on with the clock (day 94 is in it now); no date is listed twice
    expect(g.events).toHaveLength(13);
    expect(new Set(uids(g)).size).toBe(13);
    expect(uids(g).filter((u) => u === wanted)).toHaveLength(1);
    const generated = g.events.find((e) => e.get("UID") === wanted) as Map<string, string>;
    // now it is the order: its number leads the summary
    expect(unesc(generated.get("SUMMARY") ?? "")).toMatch(/^WO-\d+ Lubricate chain — Press/);
    expect(generated.get("CATEGORIES")).toBe("PM");
  });
});

// ----- the routes ----------------------------------------------------------------------------

interface RoutesWorld {
  s: TestServer;
  site: string;
  admin: TestClient;
  tom: TestClient;
  olga: TestClient;
  vic: TestClient;
}

async function routesWorld(opts: { publicUrl?: string } = {}): Promise<RoutesWorld> {
  // the paired phones sign with the machine's clock, so the server's is near it (no `hlc_drift`)
  const s = await createTestServer({
    clock: new testkit.ManualClock(Date.now()),
    timezone: ZONE,
    publicUrl: opts.publicUrl,
  });
  servers.push(s);
  const admin = await pairClient(s, FIRST_INVITE);
  const site = mainSiteId(s);
  const join = async (name: string, role: "viewer" | "operator" | "technician") => {
    const invite = await inviteFor(admin, name, role, site);
    return pairClient(s, invite.code, "browser", name);
  };
  const tom = await join("Tom Tech", "technician");
  const olga = await join("Olga Operator", "operator");
  const vic = await join("Vic Viewer", "viewer");
  s.clock.advance(1000);
  return { s, site, admin, tom, olga, vic };
}

interface Issued {
  url: string;
  created_at: number;
}

async function issue(c: TestClient): Promise<{ status: number; body: Issued }> {
  const res = await c.fetch("/api/session/calendar-link", { method: "POST" });
  return { status: res.status, body: (await res.json()) as Issued };
}

const pathOf = (url: string): string => new URL(url).pathname;
const audits = (w: RoutesWorld, what: string) =>
  w.s.runtime.listAudit(1000).filter((e) => e.what === what);

async function feedAt(s: TestServer, path: string, init: RequestInit = {}) {
  const res = await s.app.request(path, init);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

describe("making, reading and turning off the link (contracts §158.3, §158.7)", () => {
  it("shows the address once, serves the feed with its headers, and never gives the secret back", async () => {
    const w = await routesWorld({ publicUrl: "https://plant.example:8420" });
    const before = await w.tom.fetch("/api/session/calendar-link");
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({ active: false, created_at: null, last_used_at: null });

    const made = await issue(w.tom);
    expect(made.status).toBe(201);
    expect(made.body.url).toMatch(
      /^https:\/\/plant\.example:8420\/api\/calendar\/lkup_[A-Za-z0-9_-]{43}\.ics$/,
    );
    const secret = made.body.url.slice(made.body.url.indexOf("lkup_"), -".ics".length);

    const state = await w.tom.fetch("/api/session/calendar-link");
    expect(state.headers.get("cache-control")).toBe("no-store");
    const body = (await state.json()) as Record<string, unknown>;
    expect(body).toEqual({ active: true, created_at: made.body.created_at, last_used_at: null });
    expect(JSON.stringify(body)).not.toContain(secret);

    const got = await feedAt(w.s, pathOf(made.body.url));
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(got.headers.get("cache-control")).toBe("private, max-age=300");
    expect(got.headers.get("referrer-policy")).toBe("no-referrer");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(got.text.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
    // HEAD answers with the headers and no body
    const head = await feedAt(w.s, pathOf(made.body.url), { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
    // it was read: the state says when
    const used = (await (await w.tom.fetch("/api/session/calendar-link")).json()) as CalendarState;
    expect(used.last_used_at).not.toBeNull();

    // the secret is in the address and the one answer, never in the table or the audit
    const row = calendarTokensOf(w.s.runtime.db, w.tom.person_id)[0];
    expect(row?.scope).toBe("calendar");
    expect(row?.name).toBe("Calendar link");
    expect(row?.expires_at).toBeNull();
    expect(JSON.stringify(w.s.runtime.db.all("SELECT * FROM api_token"))).not.toContain(secret);
    expect(JSON.stringify(w.s.runtime.listAudit(1000))).not.toContain(secret);
    expect(audits(w, "api_token_created")).toHaveLength(1);
    expect(audits(w, "api_token_created")[0]).toMatchObject({
      who: w.tom.person_id,
      detail: { scope: "calendar", person_id: w.tom.person_id },
    });
  });

  it("falls back to the request's own origin when the plant has no address for links", async () => {
    const w = await routesWorld();
    const made = await issue(w.olga);
    expect(made.status).toBe(201);
    expect(made.body.url).toMatch(/^http:\/\/localhost\/api\/calendar\/lkup_/);
  });

  it("every role with an identity may have one; a new link stops the old one; turning off is a 204 that stops them all", async () => {
    const w = await routesWorld();
    for (const c of [w.tom, w.olga, w.vic, w.admin]) {
      expect((await issue(c)).status, c.role).toBe(201);
    }
    const first = await issue(w.tom);
    w.s.clock.advance(5);
    const second = await issue(w.tom);
    expect((await feedAt(w.s, pathOf(first.body.url))).status).toBe(404);
    expect((await feedAt(w.s, pathOf(second.body.url))).status).toBe(200);
    const revoked = audits(w, "api_token_revoked");
    expect(revoked.filter((e) => (e.detail as { via?: string }).via === "reissue")).toHaveLength(2);
    expect(revoked[0]).toMatchObject({ detail: { scope: "calendar", via: "reissue" } });
    // one active at a time
    expect(
      calendarTokensOf(w.s.runtime.db, w.tom.person_id).filter((r) => r.revoked_at === null),
    ).toHaveLength(1);

    const del = await w.tom.fetch("/api/session/calendar-link", { method: "DELETE" });
    expect(del.status).toBe(204);
    expect((await feedAt(w.s, pathOf(second.body.url))).status).toBe(404);
    expect(await (await w.tom.fetch("/api/session/calendar-link")).json()).toEqual({
      active: false,
      created_at: null,
      last_used_at: null,
    });
    const rows = audits(w, "api_token_revoked").length;
    expect((await w.tom.fetch("/api/session/calendar-link", { method: "DELETE" })).status).toBe(
      204,
    );
    expect(audits(w, "api_token_revoked")).toHaveLength(rows);
    // the others' links are untouched
    expect((await w.olga.fetch("/api/session/calendar-link")).status).toBe(200);
    expect(
      ((await (await w.olga.fetch("/api/session/calendar-link")).json()) as CalendarState).active,
    ).toBe(true);
  });

  it("is signed-in only, 5 new links per person in ten minutes, and never from a station's PIN session", async () => {
    const w = await routesWorld();
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await w.s.app.request("/api/session/calendar-link", { method });
      expect(res.status, method).toBe(401);
    }
    for (let i = 0; i < 5; i += 1) expect((await issue(w.vic)).status).toBe(201);
    const limited = await w.vic.fetch("/api/session/calendar-link", { method: "POST" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // the limit is per person
    expect((await issue(w.tom)).status).toBe(201);
    // the window moves on
    w.s.clock.advance(11 * 60_000);
    expect((await issue(w.vic)).status).toBe(201);

    const sw = await stationWorld();
    const pin = await pinSignIn(sw, sw.ann, "1234");
    expect(pin.status).toBe(200);
    const res = await sw.s.app.request("/api/session/calendar-link", {
      method: "POST",
      headers: { Authorization: `Bearer ${pin.body.token as string}` },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("stops when the person loses their last membership, and the admin API neither lists it nor revokes it", async () => {
    const w = await routesWorld();
    const made = await issue(w.tom);
    const path = pathOf(made.body.url);
    const tokenId = calendarTokensOf(w.s.runtime.db, w.tom.person_id)[0]?.node_id ?? "";

    // not among the integrations: not listed, not found for the admin's revoke, not counted
    const list = await w.admin.fetch("/api/admin/api-tokens");
    expect(((await list.json()) as { tokens: unknown[] }).tokens).toEqual([]);
    const del = await w.admin.fetch(`/api/admin/api-tokens/${tokenId}`, { method: "DELETE" });
    expect(del.status).toBe(404);
    expect(await del.json()).toEqual({ error: "token_not_found" });
    expect(w.s.runtime.apiTokens.activeCount()).toBe(0);
    expect((await feedAt(w.s, path)).status).toBe(200);

    for (const m of [...w.s.runtime.authority.store.scan("membership")]) {
      if (m.cls === "editable" && m.fields.person_id === w.tom.person_id && !m.fields.deleted_at) {
        await w.admin.node.localWrite({
          entity: "membership",
          entity_id: m.entity_id,
          kind: "delete",
          payload: {},
        });
      }
    }
    expect((await w.admin.sync()).push?.rejected ?? []).toEqual([]);
    w.s.clock.advance(1000);
    expect((await feedAt(w.s, path)).status).toBe(404);
  });

  it("a calendar link does not use up the 50 places for integrations, and 50 of them do not block a link", async () => {
    const w = await routesWorld();
    const tokens = [];
    for (let i = 0; i < 50; i += 1) tokens.push(await tokenFor(w.s, w.tom.person_id, "read"));
    expect(w.s.runtime.apiTokens.activeCount()).toBe(50);
    expect((await issue(w.olga)).status).toBe(201);
    expect(w.s.runtime.apiTokens.activeCount()).toBe(50);
    const extra = await w.admin.fetch("/api/admin/api-tokens", {
      method: "POST",
      body: JSON.stringify({ name: "one more", person_id: w.tom.person_id, scope: "read" }),
    });
    expect(extra.status).toBe(409);
    expect(await extra.json()).toEqual({ error: "too_many_tokens" });
    // and the admin cannot make one of this scope
    const asked = await w.admin.fetch("/api/admin/api-tokens", {
      method: "POST",
      body: JSON.stringify({ name: "cal", person_id: w.tom.person_id, scope: "calendar" }),
    });
    expect(asked.status).toBe(400);
  });
});

interface CalendarState {
  active: boolean;
  created_at: number | null;
  last_used_at: number | null;
}

describe("a token of one scope is no key to the other (contracts §158.2)", () => {
  it("a read or write secret in the feed's address, a session token and junk are one 404; the address limit counts them", async () => {
    const w = await routesWorld();
    const read = await tokenFor(w.s, w.tom.person_id, "read");
    const write = await tokenFor(w.s, w.tom.person_id, "write");
    for (const secret of [read.secret, write.secret, w.tom.token, "nope", "lkup_short", ""]) {
      const res = await feedAt(w.s, `/api/calendar/${secret}.ics`);
      expect(res.status, secret).toBe(404);
      expect(JSON.parse(res.text)).toEqual({ error: "not_found" });
      expect(res.headers.get("www-authenticate")).toBeNull();
    }
    expect((await feedAt(w.s, "/api/calendar/anything")).status).toBe(404);
    const refused = audits(w, "api_token_refused");
    expect(
      refused.filter((e) => (e.detail as { reason: string }).reason === "wrong_scope"),
    ).toHaveLength(2);
    // the 20 refusals an address may make in ten minutes are used up: the next is 429
    let status = 0;
    for (let i = 0; i < 20; i += 1) {
      status = (await feedAt(w.s, `/api/calendar/lkup_${"x".repeat(43)}.ics`)).status;
    }
    expect(status).toBe(429);
    // and a good link is not refused by that (a valid token never counts) — but this address is blocked until the window passes
    w.s.clock.advance(11 * 60_000);
    const made = await issue(w.tom);
    expect((await feedAt(w.s, pathOf(made.body.url))).status).toBe(200);
  });

  it("a feed that fails answers 500 without the address in any log (the secret is in the path)", async () => {
    const w = await routesWorld();
    const made = await issue(w.tom);
    const secret = made.body.url.slice(made.body.url.indexOf("lkup_"), -".ics".length);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const scan = vi.spyOn(w.s.runtime.authority.store, "scan").mockImplementation(() => {
      throw new Error(`broken near ${secret}`);
    });
    try {
      const res = await feedAt(w.s, pathOf(made.body.url));
      expect(res.status).toBe(500);
      expect(JSON.parse(res.text)).toEqual({ error: "internal_error" });
      expect(res.text).not.toContain(secret);
      expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
      expect(errors).toHaveBeenCalled();
    } finally {
      scan.mockRestore();
      errors.mockRestore();
    }
    expect((await feedAt(w.s, pathOf(made.body.url))).status).toBe(200);
  });

  it("a calendar secret is refused on /api/v1, on MCP and on the admin routes, and its node can sign nothing", async () => {
    const w = await routesWorld();
    const made = await issue(w.tom);
    const secret = made.body.url.slice(made.body.url.indexOf("lkup_"), -".ics".length);
    const id = calendarTokensOf(w.s.runtime.db, w.tom.person_id)[0]?.node_id ?? "";

    for (const path of ["/api/v1/me", "/api/v1/work-orders", "/api/v1/assets"]) {
      const a = await api(w.s, secret, path);
      expect(a.status, path).toBe(401);
      expect(a.body.error).toBe("invalid_token");
    }
    const write = await api(w.s, secret, "/api/v1/work-orders", {
      method: "POST",
      body: { site_id: w.site, title: "Sneaky" },
      headers: { "Idempotency-Key": ulid() },
    });
    expect(write.status).toBe(401);
    const mcp = await w.s.app.request("/api/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    // the session-only routes know nothing of any API token
    for (const path of ["/api/admin/api-tokens", "/sync/bootstrap", "/api/session/notifications"]) {
      expect((await api(w.s, secret, path)).status, path).toBe(401);
    }
    const reasons = audits(w, "api_token_refused").map(
      (e) => (e.detail as { reason: string }).reason,
    );
    expect(reasons.filter((r) => r === "wrong_scope").length).toBeGreaterThanOrEqual(5);
    // the node that holds it signs nothing, whatever the scope's name
    const op = await w.s.runtime.tokenOps(id, [
      rec("location", { site_id: w.site, name: "Nope" }, w.s.clock.now()),
    ]);
    expect(op.rejected.map((r) => r.reason)).toEqual(["read_only_token"]);
    // and the feed still works for what it is for
    expect((await feedAt(w.s, pathOf(made.body.url))).status).toBe(200);
  });
});
