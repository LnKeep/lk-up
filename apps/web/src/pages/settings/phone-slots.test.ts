import { describe, expect, it } from "vitest";
import { type AdminColumn, phoneSlots } from "./shared.tsx";

// docs/DESIGN_NAV.md item 4a, decided 2026-09-26: a table row is two lines on a phone.
const col = (key: string, extra: Partial<AdminColumn<unknown>> = {}): AdminColumn<unknown> => ({
  key,
  header: key,
  render: () => null,
  ...extra,
});

describe("phoneSlots", () => {
  it("makes a mono first column the lead and the next one the title", () => {
    expect(
      phoneSlots([
        col("number", { mono: true }),
        col("title"),
        col("status"),
        col("go", { actions: true }),
      ]),
    ).toEqual(["lead", "title", "labeled", "actions"]);
  });

  it("makes a plain first column the title", () => {
    expect(phoneSlots([col("name"), col("role"), col("state")])).toEqual([
      "title",
      "labeled",
      "labeled",
    ]);
  });

  it("keeps a column's own slot", () => {
    expect(
      phoneSlots([
        col("number", { mono: true }),
        col("title"),
        col("status", { phone: "meta" }),
        col("priority", { phone: "end" }),
        col("ip", { phone: "hide" }),
      ]),
    ).toEqual(["lead", "title", "meta", "end", "hide"]);
  });

  it("does not make a lone mono column a lead", () => {
    expect(phoneSlots([col("code", { mono: true })])).toEqual(["title"]);
  });
});
