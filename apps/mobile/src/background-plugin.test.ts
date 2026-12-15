import { describe, expect, it } from "vitest";
import {
  cancelBackgroundSync,
  completeBackgroundSync,
  getPendingBackgroundEvent,
  hasNativeBackground,
  LkUpBackground,
  onBackgroundSync,
  scheduleBackgroundSync,
  setPendingCount,
} from "./background-plugin";

// Outside a Capacitor shell the plugin resolves to its web stub: nothing is scheduled, nothing is
// pending, listeners never fire. The native behaviour is covered by the phone check (README,
// "Background sync").
describe("background plugin facade on the web", () => {
  it("reports no native background execution and no pending event", async () => {
    expect(hasNativeBackground()).toBe(false);
    await expect(getPendingBackgroundEvent()).resolves.toBeNull();
  });

  it("turns schedule, cancel and complete into no-ops", async () => {
    await expect(scheduleBackgroundSync()).resolves.toBeUndefined();
    await expect(cancelBackgroundSync()).resolves.toBeUndefined();
    await expect(completeBackgroundSync(true)).resolves.toBeUndefined();
    await expect(completeBackgroundSync(false)).resolves.toBeUndefined();
  });

  it("validates the pending count before touching the plugin", async () => {
    await expect(setPendingCount(-1)).rejects.toThrow(RangeError);
    await expect(setPendingCount(1.5)).rejects.toThrow(/non-negative integer/);
    await expect(setPendingCount(Number.NaN)).rejects.toThrow(RangeError);
    await expect(setPendingCount(0)).resolves.toBeUndefined();
    await expect(setPendingCount(3)).resolves.toBeUndefined();
  });

  it("returns an unsubscribe function that is safe to call", () => {
    const off = onBackgroundSync(() => {});
    expect(() => off()).not.toThrow();
  });

  it("exposes the web stub with the plugin API", async () => {
    await expect(LkUpBackground.getPending()).resolves.toEqual({ event: null });
    await expect(LkUpBackground.schedule()).resolves.toBeUndefined();
    await expect(LkUpBackground.cancel()).resolves.toBeUndefined();
    await expect(LkUpBackground.complete({ ok: true })).resolves.toBeUndefined();
    await expect(LkUpBackground.setPending({ count: 2 })).resolves.toBeUndefined();
  });
});
