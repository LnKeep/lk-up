// The one spelling of "a removed person" (contracts §127.4, review2 N8): `deleted_at` is set, to any
// value, `0` included — a hand-made delete may carry it (`DeletePayloadSchema` accepts it).

import { describe, expect, it } from "vitest";
import { DeletePayloadSchema, isPersonRemoved } from "../src/index.ts";

describe("isPersonRemoved", () => {
  it("is true for any set deleted_at, 0 included, and false for null, missing or no row", () => {
    expect(DeletePayloadSchema.safeParse({ deleted_at: 0 }).success).toBe(true);
    expect(isPersonRemoved({ deleted_at: 0 })).toBe(true);
    expect(isPersonRemoved({ deleted_at: 1_790_000_000_000 })).toBe(true);
    expect(isPersonRemoved({ deleted_at: null })).toBe(false);
    expect(isPersonRemoved({ name: "Tom" })).toBe(false);
    expect(isPersonRemoved(undefined)).toBe(false);
    expect(isPersonRemoved(null)).toBe(false);
  });
});
