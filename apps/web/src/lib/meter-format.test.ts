// How meter numbers read (phone test 0.13.0, finding 9): grouped by the locale with the unit held
// to the number, a rate with one decimal at most, a forecast day and how far it is.

import { describe, expect, it } from "vitest";
import {
  daysAhead,
  forecastDate,
  meterNumber,
  meterQuantity,
  rateQuantity,
  relativeDays,
} from "./meter-format.ts";

const NOW = Date.UTC(2026, 8, 29, 10);

describe("meter numbers on screen", () => {
  it("groups by the locale and keeps the unit with its number", () => {
    expect(meterNumber(12_500, "en")).toBe("12,500");
    expect(meterNumber(12_500, "es")).toBe("12.500");
    expect(meterNumber(1204.5, "en")).toBe("1,204.5");
    expect(meterNumber(0.12345, "en")).toBe("0.123");
    expect(meterQuantity(12_500, "h", "en")).toBe("12,500 h");
    expect(meterQuantity(40, "", "en")).toBe("40");
    expect(rateQuantity(15.625, "h", "en")).toBe("15.6 h");
    expect(rateQuantity(35, "cycles", "en")).toBe("35 cycles");
  });

  it("a forecast day: the date (with the year when not this one) and how far it is", () => {
    const oct6 = Date.UTC(2026, 9, 6, 3);
    expect(daysAhead(oct6, NOW, "UTC")).toBe(7);
    // in Los Angeles it is still the evening of Oct 5
    expect(daysAhead(oct6, NOW, "America/Los_Angeles")).toBe(6);
    expect(forecastDate(oct6, NOW, "UTC", "en")).toBe("Oct 6");
    expect(forecastDate(Date.UTC(2027, 2, 3, 12), NOW, "UTC", "en")).toBe("Mar 3, 2027");
    expect(relativeDays(7, "en")).toBe("in 7 days");
    expect(relativeDays(1, "en")).toBe("tomorrow");
    expect(relativeDays(0, "en")).toBe("today");
    expect(relativeDays(-3, "en")).toBe("3 days ago");
    expect(relativeDays(150, "en")).toBe("in 5 months");
    expect(relativeDays(7, "es")).toBe("dentro de 7 días");
  });
});
