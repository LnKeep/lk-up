// Contracts §31: the nightly slot is 02:00 on the zone's wall clock, one per zone date; a 02:00
// that never happens moves to the first instant after the gap, a repeated one is taken once.

import { describe, expect, it } from "vitest";
import { currentSlot, FRESH_MS, HOUR_MS, nextSlot, nextSnapshotAt, slotOn } from "./schedule.ts";

const utc = (iso: string) => Date.parse(iso);
const MIN = 60_000;

describe("nightly slot (contracts §31)", () => {
  it("is 02:00 local in every zone", () => {
    const day = { y: 2027, mo: 9, d: 27 };
    expect(slotOn(day, "America/Los_Angeles")).toEqual({
      date: "2027-09-27",
      at: utc("2027-09-27T09:00:00Z"),
    });
    expect(slotOn(day, "Europe/Berlin").at).toBe(utc("2027-09-27T00:00:00Z"));
    expect(slotOn(day, "Asia/Kolkata").at).toBe(utc("2027-09-26T20:30:00Z"));
    expect(slotOn(day, "Pacific/Auckland").at).toBe(utc("2027-09-26T13:00:00Z"));
    expect(slotOn(day, "UTC").at).toBe(utc("2027-09-27T02:00:00Z"));
  });

  it("current slot: today's once 02:00 has come, else yesterday's; next slot: strictly after", () => {
    const zone = "America/Los_Angeles";
    const before = utc("2027-09-27T08:59:59Z"); // 01:59:59 PDT
    expect(currentSlot(before, zone).date).toBe("2027-09-26");
    expect(nextSlot(before, zone)).toEqual({ date: "2027-09-27", at: utc("2027-09-27T09:00:00Z") });
    const at = utc("2027-09-27T09:00:00Z");
    expect(currentSlot(at, zone)).toEqual({ date: "2027-09-27", at });
    expect(nextSlot(at, zone)).toEqual({ date: "2027-09-28", at: utc("2027-09-28T09:00:00Z") });
    // Late evening in Kolkata is already the next UTC day, still the same site date.
    expect(currentSlot(utc("2027-09-27T18:00:00Z"), "Asia/Kolkata").date).toBe("2027-09-27");
    expect(currentSlot(utc("2027-09-27T21:00:00Z"), "Asia/Kolkata").date).toBe("2027-09-28");
  });

  it("clocks going forward: a 02:00 that does not exist is the first instant after the gap", () => {
    // Los Angeles, 14 March 2027: 02:00 PST jumps to 03:00 PDT.
    expect(slotOn({ y: 2027, mo: 3, d: 14 }, "America/Los_Angeles").at).toBe(
      utc("2027-03-14T10:00:00Z"),
    );
    expect(currentSlot(utc("2027-03-14T09:59:00Z"), "America/Los_Angeles").date).toBe("2027-03-13");
    expect(currentSlot(utc("2027-03-14T10:00:00Z"), "America/Los_Angeles").date).toBe("2027-03-14");
    // Berlin, 28 March 2027: 02:00 CET jumps to 03:00 CEST.
    expect(slotOn({ y: 2027, mo: 3, d: 28 }, "Europe/Berlin").at).toBe(utc("2027-03-28T01:00:00Z"));
    // Lord Howe, 3 October 2027: a half-hour jump from 02:00 to 02:30.
    expect(slotOn({ y: 2027, mo: 10, d: 3 }, "Australia/Lord_Howe").at).toBe(
      utc("2027-10-02T15:30:00Z"),
    );
  });

  it("clocks going back: a repeated 02:00 is one slot, its first instant", () => {
    // Berlin, 31 October 2027: 03:00 CEST goes back to 02:00 CET; 02:00-02:59 happens twice.
    const zone = "Europe/Berlin";
    const first = utc("2027-10-31T00:00:00Z");
    const second = utc("2027-10-31T01:00:00Z");
    expect(slotOn({ y: 2027, mo: 10, d: 31 }, zone).at).toBe(first);
    expect(currentSlot(first, zone)).toEqual({ date: "2027-10-31", at: first });
    expect(currentSlot(second, zone)).toEqual({ date: "2027-10-31", at: first });
    expect(currentSlot(second + 30 * MIN, zone).date).toBe("2027-10-31");
    expect(nextSlot(first, zone).date).toBe("2027-11-01");
    expect(nextSlot(second, zone)).toEqual({ date: "2027-11-01", at: utc("2027-11-01T01:00:00Z") });
    // Los Angeles, 7 November 2027: 01:00-01:59 repeats, 02:00 PST is once.
    expect(slotOn({ y: 2027, mo: 11, d: 7 }, "America/Los_Angeles").at).toBe(
      utc("2027-11-07T10:00:00Z"),
    );
    // The two 23-hour and 25-hour days around it still have one slot each.
    const la = "America/Los_Angeles";
    expect(nextSlot(utc("2027-11-06T09:00:00Z"), la).at).toBe(utc("2027-11-07T10:00:00Z"));
    expect(nextSlot(utc("2027-11-07T10:00:00Z"), la).at).toBe(utc("2027-11-08T10:00:00Z"));
  });

  it("nextSnapshotAt: now when due, else the next slot a fresh snapshot does not skip, or the retry", () => {
    const zone = "UTC";
    const now = utc("2027-09-27T12:00:00Z");
    expect(nextSnapshotAt({ now, zone, due: true, newest: null, retryAt: null })).toBe(now);
    expect(nextSnapshotAt({ now, zone, due: false, newest: null, retryAt: null })).toBe(
      utc("2027-09-28T02:00:00Z"),
    );
    // Due, but a snapshot from 01:00 is fresh: tonight's 02:00 is 25 h after it.
    expect(
      nextSnapshotAt({ now, zone, due: true, newest: utc("2027-09-27T01:00:00Z"), retryAt: null }),
    ).toBe(utc("2027-09-28T02:00:00Z"));
    // A snapshot at 23:00 makes the 02:00 three hours later skip: the night after.
    expect(
      nextSnapshotAt({
        now: utc("2027-09-27T23:30:00Z"),
        zone,
        due: false,
        newest: utc("2027-09-27T23:00:00Z"),
        retryAt: null,
      }),
    ).toBe(utc("2027-09-29T02:00:00Z"));
    expect(nextSnapshotAt({ now, zone, due: true, newest: null, retryAt: now + HOUR_MS })).toBe(
      now + HOUR_MS,
    );
    expect(FRESH_MS).toBe(20 * HOUR_MS);
  });
});
