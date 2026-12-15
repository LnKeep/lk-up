import { beforeEach, describe, expect, it, vi } from "vitest";

// Inside a Capacitor shell (faked): the permission is asked once and callers at the same moment
// share the one prompt (contracts §139.5 asks after sign-in, §176 asks before it plans).
const plugin = vi.hoisted(() => ({
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: plugin }));

import { ensureLocalNotificationPermission } from "./local-notifications";

describe("the notification permission in a native shell", () => {
  beforeEach(() => {
    plugin.checkPermissions.mockReset();
    plugin.requestPermissions.mockReset();
  });

  it("asks once for two callers at the same moment, and both get the answer", async () => {
    plugin.checkPermissions.mockResolvedValue({ display: "prompt" });
    let answer: (v: { display: string }) => void = () => undefined;
    plugin.requestPermissions.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const a = ensureLocalNotificationPermission();
    const b = ensureLocalNotificationPermission();
    await Promise.resolve();
    answer({ display: "granted" });
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
    expect(plugin.requestPermissions).toHaveBeenCalledTimes(1);
  });

  it("does not ask again once the OS has an answer", async () => {
    plugin.checkPermissions.mockResolvedValue({ display: "denied" });
    await expect(ensureLocalNotificationPermission()).resolves.toBe(false);
    plugin.checkPermissions.mockResolvedValue({ display: "granted" });
    await expect(ensureLocalNotificationPermission()).resolves.toBe(true);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
  });

  it("a plugin that throws is a no", async () => {
    plugin.checkPermissions.mockRejectedValue(new Error("unavailable"));
    await expect(ensureLocalNotificationPermission()).resolves.toBe(false);
  });
});
