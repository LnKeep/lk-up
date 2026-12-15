// Contracts §177.1 (d): the pure reader behind the line in Settings → My notifications.

import type { EditableState } from "@lkup/sync";
import { describe, expect, it } from "vitest";
import {
  channelRelayOf,
  channelSitesOf,
  notifyChannelOf,
  plantSsidsOf,
  pushStateOf,
} from "./notify-channel.ts";

const ME = "01DEVICEME000000000000000A";
const OTHER = "01DEVICEOTHER00000000000B";
const SITES = [
  { name: "South plant", ssids: ["South-Floor", "Shared"] },
  { name: "North plant", ssids: ["North-Floor", "Shared"] },
  { name: "Annex", ssids: [] },
];

describe("notifyChannelOf (contracts §177.1 (d))", () => {
  it("a service stream of this device is local push, with the networks of the person's sites in site-name order, each once", () => {
    const channel = notifyChannelOf([{ node_id: ME, via: "service" }], ME, SITES, null);
    expect(channel).toEqual({
      kind: "local",
      appOpen: false,
      ssids: ["North-Floor", "Shared", "South-Floor"],
    });
  });

  it("local push with no network named is still local push, with no names", () => {
    expect(notifyChannelOf([{ node_id: ME, via: "service" }], ME, [], null)).toEqual({
      kind: "local",
      appOpen: false,
      ssids: [],
    });
  });

  it("an app stream of this device is the app open and nothing more", () => {
    expect(notifyChannelOf([{ node_id: ME, via: "app" }], ME, SITES, null)).toMatchObject({
      kind: "none",
      appOpen: true,
    });
  });

  it("the relay's registration is internet push — until a service stream makes it local", () => {
    expect(notifyChannelOf([], ME, SITES, { registered: true })).toMatchObject({
      kind: "internet",
      appOpen: false,
    });
    expect(
      notifyChannelOf([{ node_id: ME, via: "app" }], ME, SITES, { registered: true }),
    ).toMatchObject({
      kind: "internet",
      appOpen: true,
    });
    expect(
      notifyChannelOf([{ node_id: ME, via: "service" }], ME, SITES, { registered: true }).kind,
    ).toBe("local");
    // a relay entry that says not registered is nothing
    expect(notifyChannelOf([], ME, SITES, { registered: false }).kind).toBe("none");
  });

  it("the server's push field feeds it (contracts §179.6): registered only while the relay works and holds this device", () => {
    const device = { platform: "ios", registered_at: 1, last_ok_at: null, failures: 0 };
    const reads = (push: Parameters<typeof channelRelayOf>[0]) =>
      notifyChannelOf([], ME, SITES, channelRelayOf(push)).kind;
    expect(reads({ relay: "on", device })).toBe("internet");
    // a relay that refuses the key, a relay that is off, a device without a token: nothing reaches it
    expect(reads({ relay: "error", device })).toBe("none");
    expect(reads({ relay: "off", device })).toBe("none");
    expect(reads({ relay: "off", device: null })).toBe("none");
    expect(reads({ relay: "on", device: null })).toBe("none");
    // an older server sends none: the reader is told nothing
    expect(channelRelayOf(undefined)).toBeNull();
    expect(channelRelayOf(null)).toBeNull();
    expect(channelRelayOf({ relay: "on", device })).toEqual({ registered: true });
    expect(channelRelayOf({ relay: "on", device: null })).toEqual({ registered: false });
    // a service stream still wins over the registration
    expect(
      notifyChannelOf(
        [{ node_id: ME, via: "service" }],
        ME,
        SITES,
        channelRelayOf({ relay: "on", device }),
      ).kind,
    ).toBe("local");
  });

  it("pushStateOf: off, error, registered, unregistered — and null from an older server", () => {
    const device = { platform: "ios", registered_at: 1, last_ok_at: null, failures: 0 };
    expect(pushStateOf({ relay: "off", device: null })).toBe("off");
    expect(pushStateOf({ relay: "off", device })).toBe("off");
    expect(pushStateOf({ relay: "error", device })).toBe("error");
    expect(pushStateOf({ relay: "on", device })).toBe("registered");
    expect(pushStateOf({ relay: "on", device: null })).toBe("unregistered");
    expect(pushStateOf(undefined)).toBeNull();
    expect(pushStateOf(null)).toBeNull();
  });

  it("pushStateOf: a phone whose build cannot register reads «unavailable» whatever the server says (contracts §180.4)", () => {
    const device = { platform: "ios", registered_at: 1, last_ok_at: null, failures: 0 };
    for (const push of [
      { relay: "off", device: null },
      { relay: "on", device },
      { relay: "error", device: null },
      null,
      undefined,
    ] as const) {
      expect(pushStateOf(push, "unavailable")).toBe("unavailable");
    }
    // The other states of the phone's own registration say nothing the server does not already say.
    for (const own of ["pending", "registered", "denied", null, undefined] as const) {
      expect(pushStateOf({ relay: "on", device }, own)).toBe("registered");
      expect(pushStateOf({ relay: "off", device: null }, own)).toBe("off");
      expect(pushStateOf(null, own)).toBeNull();
    }
    // The relay a reader hands to the channel line is the server's alone.
    expect(channelRelayOf({ relay: "on", device })).toEqual({ registered: true });
  });

  it("another device's streams are not this device's", () => {
    expect(
      notifyChannelOf(
        [
          { node_id: OTHER, via: "service" },
          { node_id: OTHER, via: "app" },
        ],
        ME,
        SITES,
        null,
      ),
    ).toMatchObject({ kind: "none", appOpen: false });
  });

  it("no streams, an older server (null / undefined) and an unknown device read as none", () => {
    for (const streams of [[], null, undefined]) {
      expect(notifyChannelOf(streams, ME, SITES, null), String(streams)).toMatchObject({
        kind: "none",
        appOpen: false,
      });
    }
    expect(notifyChannelOf([{ node_id: ME, via: "service" }], null, SITES, null).kind).toBe("none");
  });

  it("does not reorder the sites it was given", () => {
    const given = [...SITES];
    notifyChannelOf([{ node_id: ME, via: "service" }], ME, given, null);
    expect(given).toEqual(SITES);
  });
});

describe("plantSsidsOf (contracts §177.1, §180.3)", () => {
  it("the networks of the person's sites in site-name order, each once — what the iPhone's extension matches", () => {
    expect(plantSsidsOf(SITES)).toEqual(["North-Floor", "Shared", "South-Floor"]);
    expect(plantSsidsOf(SITES)).toEqual(notifyChannelOf(null, null, SITES, null).ssids);
  });

  it("no sites, or sites naming nothing, give no networks; the sites are not reordered", () => {
    expect(plantSsidsOf([])).toEqual([]);
    expect(plantSsidsOf([{ name: "Annex", ssids: [] }])).toEqual([]);
    const given = [...SITES];
    plantSsidsOf(given);
    expect(given).toEqual(SITES);
  });
});

describe("channelSitesOf", () => {
  const state = (fields: Record<string, unknown>) => ({ fields }) as unknown as EditableState;

  it("takes the name and reads the networks defensively", () => {
    expect(
      channelSitesOf([
        state({ name: "North plant", wifi_ssids: [" Plant ", "Plant", 3, ""] }),
        state({ name: "Annex", wifi_ssids: null }),
        state({ wifi_ssids: "Plant" }),
      ]),
    ).toEqual([
      { name: "North plant", ssids: ["Plant"] },
      { name: "Annex", ssids: [] },
      { name: "", ssids: [] },
    ]);
  });
});
