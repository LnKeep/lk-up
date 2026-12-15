import { Capacitor } from "@capacitor/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { haptic, playHaptic } from "./haptics";

// The plugin is a proxy that cannot be spied on: a stand-in with the three calls the cues use.
const plugin = vi.hoisted(() => ({ vibrate: vi.fn(), impact: vi.fn(), notification: vi.fn() }));
vi.mock("@capacitor/haptics", () => ({
  Haptics: plugin,
  ImpactStyle: { Light: "LIGHT" },
  NotificationType: { Success: "SUCCESS", Warning: "WARNING" },
}));

// Outside a Capacitor shell the cue reaches `navigator.vibrate` when the browser has it and
// nothing otherwise; it never throws (contracts §139.2). The native cues are the phone check.
describe("haptics on the web", () => {
  // Node exposes `navigator` as a getter on the global: it is replaced by an own property.
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const setNavigator = (value: unknown) =>
    Object.defineProperty(globalThis, "navigator", { value, configurable: true, writable: true });
  afterEach(() => {
    if (saved) Object.defineProperty(globalThis, "navigator", saved);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  it("vibrates with a pattern per cue where the browser can", async () => {
    const vibrate = vi.fn((_pattern: number | number[]) => true);
    setNavigator({ vibrate });
    await playHaptic("tap");
    await playHaptic("success");
    await playHaptic("warning");
    await playHaptic("notice");
    expect(vibrate.mock.calls.map((c) => c[0])).toEqual([15, [20, 40, 20], [70], [200, 100, 200]]);
  });

  it("does nothing, and does not throw, without vibrate", async () => {
    setNavigator({});
    await expect(playHaptic("success")).resolves.toBeUndefined();
    expect(() => haptic("tap")).not.toThrow();
  });

  it("swallows a vibrate that throws", () => {
    setNavigator({
      vibrate: () => {
        throw new Error("not allowed");
      },
    });
    expect(() => haptic("warning")).not.toThrow();
  });
});

// Contracts §175.5: `notice` is a full vibration in the app, not a Taptic tick; the feel is the phone check.
describe("the notice cue in the native shell", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    plugin.vibrate.mockReset();
    plugin.impact.mockReset();
    plugin.notification.mockReset();
  });

  it("vibrates for 300 ms through the Haptics plugin and uses no impact or notification", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    await playHaptic("notice");
    expect(plugin.vibrate).toHaveBeenCalledExactlyOnceWith({ duration: 300 });
    expect(plugin.impact).not.toHaveBeenCalled();
    expect(plugin.notification).not.toHaveBeenCalled();
  });

  it("leaves the other cues as they were", async () => {
    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    await playHaptic("tap");
    await playHaptic("success");
    expect(plugin.impact).toHaveBeenCalledExactlyOnceWith({ style: "LIGHT" });
    expect(plugin.notification).toHaveBeenCalledExactlyOnceWith({ type: "SUCCESS" });
    expect(plugin.vibrate).not.toHaveBeenCalled();
  });
});
