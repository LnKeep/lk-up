// Contracts §90: the station settings (idle minutes, tiles or PIN pad) and what a station keeps
// in localStorage — a flag and, while someone is signed in, the site, the mode and the idle time.

import { afterEach, describe, expect, it } from "vitest";
import {
  isStationDevice,
  readStationInfo,
  setStationDevice,
  writeStationInfo,
} from "../lib/station.ts";
import { parseIdleMin, withStationSettings } from "../pages/settings/StationSetting.tsx";

afterEach(() => {
  setStationDevice(false);
  writeStationInfo(null);
});

describe("station settings", () => {
  it("takes whole minutes from 1 to 240", () => {
    expect(parseIdleMin(" 10 ")).toBe(10);
    expect(parseIdleMin("240")).toBe(240);
    expect(parseIdleMin("0")).toBeNull();
    expect(parseIdleMin("241")).toBeNull();
    expect(parseIdleMin("2.5")).toBeNull();
    expect(parseIdleMin("")).toBeNull();
  });

  it("keeps the other keys and drops the defaults", () => {
    expect(withStationSettings({ max_file_mb: 5 }, 10, "tiles")).toEqual({ max_file_mb: 5 });
    expect(withStationSettings({ station_idle_min: 3 }, 10, "tiles")).toBeNull();
    expect(withStationSettings({}, 3, "pad")).toEqual({ station_idle_min: 3, station_mode: "pad" });
  });
});

describe("what a station keeps on the device", () => {
  it("a flag and the station's info, never anything about PINs", () => {
    expect(isStationDevice()).toBe(false);
    setStationDevice(true);
    expect(isStationDevice()).toBe(true);
    const info = {
      node_id: "N",
      site_id: "S",
      site_name: "Plant A",
      mode: "tiles" as const,
      idle_min: 10,
    };
    writeStationInfo(info);
    expect(readStationInfo()).toEqual(info);
    const stored = Object.keys(globalThis.localStorage).map((k) =>
      globalThis.localStorage.getItem(k),
    );
    expect(stored.join(" ")).not.toMatch(/pin_hash|scrypt/i);
    writeStationInfo(null);
    expect(readStationInfo()).toBeNull();
  });
});
