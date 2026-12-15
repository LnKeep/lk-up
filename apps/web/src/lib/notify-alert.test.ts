// Contracts §175.5 and §175.6: the two switches of a screen (defaults, keys, a storage that throws),
// and the alert of a new banner — a chime by Web Audio that plays only after the page's first tap
// or key, is silent on a context that is still asleep, is muted by Sound and vibration, comes once
// per burst, and is «ambient» where WebKit has `navigator.audioSession`; the vibration is the
// `notice` cue. The host that calls it for a shown banner only is `__tests__/NotifyBanners.test.tsx`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_GAP_MS,
  alertNewBanner,
  DEFAULT_NOTIFY_SWITCHES,
  NOTIFY_BANNERS_KEY,
  NOTIFY_SOUND_KEY,
  playChime,
  readNotifySwitches,
  resetNotifyAlert,
  saveNotifySwitches,
} from "./notify-alert.ts";
import { notifyStore } from "./notify-banners.ts";

/** What the page's `AudioContext` would be: the oscillators it made, and whether `resume` wakes it. */
class FakeAudioContext {
  static made: FakeAudioContext[] = [];
  static startsAs: "running" | "suspended" = "suspended";
  static wakes = true;
  state: string = FakeAudioContext.startsAs;
  currentTime = 10;
  destination = {};
  oscillators: Array<{
    type: string;
    frequency: { value: number };
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
  }> = [];
  resume = vi.fn(async () => {
    if (FakeAudioContext.wakes) this.state = "running";
  });
  constructor() {
    FakeAudioContext.made.push(this);
  }
  createOscillator() {
    const osc = {
      type: "",
      frequency: { value: 0 },
      start: vi.fn(),
      stop: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null as null | (() => void),
    };
    this.oscillators.push(osc);
    return osc;
  }
  createGain() {
    return {
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
}

const tap = () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
const key = () => document.body.dispatchEvent(new Event("keydown", { bubbles: true }));
const lastContext = () => FakeAudioContext.made.at(-1);

describe("the switches of this screen (contracts §175.1 f)", () => {
  it("are both on by default, and `off` is the only stored word that turns one off", () => {
    expect(readNotifySwitches()).toEqual({ banners: true, sound: true });
    expect(DEFAULT_NOTIFY_SWITCHES).toEqual({ banners: true, sound: true });
    localStorage.setItem(NOTIFY_BANNERS_KEY, "false");
    localStorage.setItem(NOTIFY_SOUND_KEY, "0");
    expect(readNotifySwitches()).toEqual({ banners: true, sound: true });
    localStorage.setItem(NOTIFY_BANNERS_KEY, "off");
    expect(readNotifySwitches()).toEqual({ banners: false, sound: true });
    localStorage.setItem(NOTIFY_SOUND_KEY, "off");
    expect(readNotifySwitches()).toEqual({ banners: false, sound: false });
  });

  it("are written under their keys: `off` stored, on removes the key", () => {
    expect(NOTIFY_BANNERS_KEY).toBe("lkup.notify.banners");
    expect(NOTIFY_SOUND_KEY).toBe("lkup.notify.sound");
    saveNotifySwitches({ banners: false, sound: true });
    expect(localStorage.getItem(NOTIFY_BANNERS_KEY)).toBe("off");
    expect(localStorage.getItem(NOTIFY_SOUND_KEY)).toBeNull();
    saveNotifySwitches({ banners: true, sound: false });
    expect(localStorage.getItem(NOTIFY_BANNERS_KEY)).toBeNull();
    expect(localStorage.getItem(NOTIFY_SOUND_KEY)).toBe("off");
    saveNotifySwitches(DEFAULT_NOTIFY_SWITCHES);
    expect(localStorage.length).toBe(0);
  });

  it("turning banners off takes down those on show; sound off leaves them", () => {
    notifyStore.reset();
    notifyStore.receive({ id: "n-1", title: null, text: "One", link: null }, true);
    saveNotifySwitches({ banners: true, sound: false });
    expect(notifyStore.getSnapshot().banners).toHaveLength(1);
    saveNotifySwitches({ banners: false, sound: false });
    expect(notifyStore.getSnapshot().banners).toHaveLength(0);
    notifyStore.reset();
  });

  describe("on a storage that throws", () => {
    afterEach(() => {
      vi.restoreAllMocks();
      resetNotifyAlert();
    });

    it("reads as on, and does not throw on a write", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      expect(readNotifySwitches()).toEqual({ banners: true, sound: true });
      expect(() => saveNotifySwitches({ banners: true, sound: true })).not.toThrow();
    });

    it("keeps a choice the storage refused until the app reloads", () => {
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("full");
      });
      saveNotifySwitches({ banners: true, sound: false });
      expect(readNotifySwitches()).toEqual({ banners: true, sound: false });
      vi.restoreAllMocks();
      // the storage works again: the next write is the truth
      saveNotifySwitches({ banners: true, sound: true });
      expect(readNotifySwitches()).toEqual({ banners: true, sound: true });
    });
  });
});

describe("the chime and the vibration of a new banner (contracts §175.5)", () => {
  const vibrate = vi.fn((_pattern: number | number[]) => true);

  beforeEach(() => {
    resetNotifyAlert();
    FakeAudioContext.made = [];
    FakeAudioContext.startsAs = "suspended";
    FakeAudioContext.wakes = true;
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vibrate.mockClear();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "vibrate");
    Reflect.deleteProperty(navigator, "audioSession");
    resetNotifyAlert();
  });

  it("plays nothing before the page's first tap or key, and throws nothing; the vibration does not wait", () => {
    expect(playChime()).toBe(false);
    expect(() => alertNewBanner(1_000)).not.toThrow();
    expect(FakeAudioContext.made).toHaveLength(0);
    expect(vibrate).toHaveBeenCalledExactlyOnceWith([200, 100, 200]);
  });

  it("makes one context in the first tap, wakes it, and then plays two sine tones", () => {
    tap();
    expect(FakeAudioContext.made).toHaveLength(1);
    const ctx = lastContext() as FakeAudioContext;
    expect(ctx.resume).toHaveBeenCalledOnce();
    expect(ctx.state).toBe("running");
    expect(playChime()).toBe(true);
    expect(ctx.oscillators.map((o) => [o.type, o.frequency.value])).toEqual([
      ["sine", 880],
      ["sine", 1175],
    ]);
    // 880 Hz for 110 ms from now, 1175 Hz for 160 ms right after it (the clock reads 10 s)
    expect(ctx.oscillators[0]?.start).toHaveBeenCalledWith(10);
    expect(ctx.oscillators[0]?.stop.mock.calls[0]?.[0]).toBeCloseTo(10.13, 5);
    expect(ctx.oscillators[1]?.start.mock.calls[0]?.[0]).toBeCloseTo(10.11, 5);
    expect(ctx.oscillators[1]?.stop.mock.calls[0]?.[0]).toBeCloseTo(10.29, 5);
    // later taps and keys reuse the context; a running one is not woken again
    key();
    tap();
    expect(FakeAudioContext.made).toHaveLength(1);
    expect(ctx.resume).toHaveBeenCalledOnce();
  });

  it("a key is a gesture too", () => {
    key();
    expect(FakeAudioContext.made).toHaveLength(1);
    expect(playChime()).toBe(true);
  });

  it("a context that stays suspended plays nothing and throws nothing", () => {
    FakeAudioContext.wakes = false;
    tap();
    const ctx = lastContext() as FakeAudioContext;
    expect(ctx.state).toBe("suspended");
    expect(playChime()).toBe(false);
    expect(() => alertNewBanner(1_000)).not.toThrow();
    expect(ctx.oscillators).toHaveLength(0);
    // the next gesture wakes it
    FakeAudioContext.wakes = true;
    tap();
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(playChime()).toBe(true);
  });

  it("a page with no Web Audio, or one that refuses a context, is silent and fine", () => {
    vi.stubGlobal("AudioContext", undefined);
    expect(() => tap()).not.toThrow();
    expect(playChime()).toBe(false);
    vi.stubGlobal(
      "AudioContext",
      class {
        constructor() {
          throw new Error("not allowed");
        }
      },
    );
    expect(() => tap()).not.toThrow();
    expect(playChime()).toBe(false);
    expect(() => alertNewBanner(5_000)).not.toThrow();
  });

  it("plays a banner's chime and vibrates once, then not again inside two seconds", () => {
    tap();
    const ctx = lastContext() as FakeAudioContext;
    alertNewBanner(10_000);
    expect(ctx.oscillators).toHaveLength(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
    // a burst is one alert
    alertNewBanner(10_000 + ALERT_GAP_MS - 1);
    expect(ctx.oscillators).toHaveLength(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
    alertNewBanner(10_000 + ALERT_GAP_MS);
    expect(ctx.oscillators).toHaveLength(4);
    expect(vibrate).toHaveBeenCalledTimes(2);
  });

  it("is muted by Sound and vibration, chime and vibration both, and does not use up the burst window", () => {
    tap();
    const ctx = lastContext() as FakeAudioContext;
    saveNotifySwitches({ banners: true, sound: false });
    alertNewBanner(10_000);
    expect(ctx.oscillators).toHaveLength(0);
    expect(vibrate).not.toHaveBeenCalled();
    saveNotifySwitches({ banners: true, sound: true });
    alertNewBanner(10_001);
    expect(ctx.oscillators).toHaveLength(2);
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("sets audioSession to ambient where WebKit has one, so the silent switch mutes the chime", () => {
    const session = { type: "auto" };
    Object.defineProperty(navigator, "audioSession", { value: session, configurable: true });
    expect(session.type).toBe("auto");
    tap();
    expect(session.type).toBe("ambient");
  });

  it("works without an audioSession, and uses the prefixed context where that is all there is", () => {
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", FakeAudioContext);
    expect(() => tap()).not.toThrow();
    expect(FakeAudioContext.made).toHaveLength(1);
    expect(playChime()).toBe(true);
  });
});
