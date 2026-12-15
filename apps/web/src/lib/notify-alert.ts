// The alert of a new banner (contracts §175.5, §175.6): a short chime and a vibration, and the two
// switches that belong to this screen — **Banners in the app** and **Sound and vibration**, both on
// by default. Kept in localStorage like Appearance (`lib/theme.ts`): phones and PCs on a plant floor
// are shared, so a person's choice is the screen's, not the person's. `off` is stored; anything else,
// or a storage that throws, is on.
//
// The chime is two sine tones made by Web Audio: no audio file to license, ship or precache, and it
// works offline. A browser plays sound only after a gesture, so one `AudioContext` is made (or
// resumed) in the page's first `pointerdown` / `keydown`, listened for from the load of this module —
// a station's PIN taps count. Before one the banner is silent, and a context that is still
// `suspended` plays nothing and throws nothing. Where WebKit has `navigator.audioSession` the chime
// is «ambient»: on an iPhone the ring/silent switch mutes it and the music keeps playing. The
// vibration has no such switch (`haptic("notice")`, apps/mobile/src/haptics.ts).

import { haptic } from "@lkup/mobile";
import { useCallback, useState } from "react";
import { notifyStore } from "./notify-banners.ts";

export const NOTIFY_BANNERS_KEY = "lkup.notify.banners";
export const NOTIFY_SOUND_KEY = "lkup.notify.sound";

export interface NotifySwitches {
  /** A banner at the top when a notification arrives while the app is open. */
  banners: boolean;
  /** The chime, and the vibration on a phone. */
  sound: boolean;
}

/** What a screen starts with: banners and sound on. */
export const DEFAULT_NOTIFY_SWITCHES: NotifySwitches = { banners: true, sound: true };

/** A burst of banners is one alert: at most one chime and vibration per this long. */
export const ALERT_GAP_MS = 2_000;

/** The two tones: pitch, start offset and length in seconds. */
const TONES = [
  { hz: 880, at: 0, len: 0.11 },
  { hz: 1175, at: 0.11, len: 0.16 },
] as const;
/** The loudest the chime gets (a gain, 0..1): a notice, not an alarm. */
const PEAK_GAIN = 0.2;
/** The soft attack, then an exponential release to this floor. */
const ATTACK_S = 0.012;
const FLOOR_GAIN = 0.0001;

// ——— The switches ———

/** Writes the storage refused (blocked or full): the choice still applies until the app reloads. */
const unsaved = new Map<string, boolean>();

function readSwitch(key: string): boolean {
  const kept = unsaved.get(key);
  if (kept !== undefined) return kept;
  try {
    return globalThis.localStorage?.getItem(key) !== "off";
  } catch {
    return true;
  }
}

function writeSwitch(key: string, on: boolean): void {
  try {
    if (on) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, "off");
    unsaved.delete(key);
  } catch {
    unsaved.set(key, on);
  }
}

/** The stored switches; read at each frame, so a change in Settings applies to the next banner. */
export function readNotifySwitches(): NotifySwitches {
  return { banners: readSwitch(NOTIFY_BANNERS_KEY), sound: readSwitch(NOTIFY_SOUND_KEY) };
}

/** Persists the switches (the default removes the key); banners turned off take down those on show. */
export function saveNotifySwitches(next: NotifySwitches): void {
  writeSwitch(NOTIFY_BANNERS_KEY, next.banners);
  writeSwitch(NOTIFY_SOUND_KEY, next.sound);
  if (!next.banners) notifyStore.dismissAll();
}

/** The switches with a setter that persists each change (Settings → My notifications). */
export function useNotifySwitches(): [NotifySwitches, (next: NotifySwitches) => void] {
  const [switches, setSwitches] = useState<NotifySwitches>(readNotifySwitches);
  const set = useCallback((next: NotifySwitches) => {
    saveNotifySwitches(next);
    setSwitches(next);
  }, []);
  return [switches, set];
}

// ——— The chime ———

type AudioContextClass = new () => AudioContext;

const audio: { ctx: AudioContext | null; lastAt: number } = {
  ctx: null,
  lastAt: Number.NEGATIVE_INFINITY,
};

function audioContextClass(): AudioContextClass | undefined {
  const g = globalThis as {
    AudioContext?: AudioContextClass;
    webkitAudioContext?: AudioContextClass;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

/** The page's first (and every later) tap or key: make the context, or wake it if it sleeps. */
function unlock(): void {
  try {
    if (!audio.ctx) {
      const Context = audioContextClass();
      if (!Context) return;
      const session = (globalThis.navigator as { audioSession?: { type: string } } | undefined)
        ?.audioSession;
      if (session) session.type = "ambient";
      audio.ctx = new Context();
    }
    // `interrupted` (a call, Siri) is not in the standard states; a later gesture wakes it too.
    if (audio.ctx.state !== "running") void Promise.resolve(audio.ctx.resume()).catch(() => {});
  } catch {
    // No Web Audio, or the page may not use it: banners stay silent.
  }
}

if (typeof window !== "undefined") {
  for (const type of ["pointerdown", "keydown"] as const) {
    window.addEventListener(type, unlock, { capture: true, passive: true });
  }
}

/** Plays the two tones; false when the page has had no gesture yet (nothing plays, nothing throws). */
export function playChime(): boolean {
  const ctx = audio.ctx;
  if (!ctx || ctx.state !== "running") return false;
  try {
    const now = ctx.currentTime;
    for (const tone of TONES) {
      const start = now + tone.at;
      const end = start + tone.len;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = tone.hz;
      gain.gain.setValueAtTime(FLOOR_GAIN, start);
      gain.gain.linearRampToValueAtTime(PEAK_GAIN, start + ATTACK_S);
      gain.gain.exponentialRampToValueAtTime(FLOOR_GAIN, end);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(start);
      osc.stop(end + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * A banner was just put up: chime and vibrate, if Sound and vibration is on and the last alert is
 * more than `ALERT_GAP_MS` old (a burst is one). The silent switch of an iPhone mutes the chime only.
 */
export function alertNewBanner(now: number = Date.now()): void {
  if (!readNotifySwitches().sound) return;
  if (now - audio.lastAt < ALERT_GAP_MS) return;
  audio.lastAt = now;
  playChime();
  haptic("notice");
}

/** Tests: forget the context, the burst window and the writes the storage refused. */
export function resetNotifyAlert(): void {
  audio.ctx = null;
  audio.lastAt = Number.NEGATIVE_INFINITY;
  unsaved.clear();
}
