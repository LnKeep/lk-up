import { Capacitor } from "@capacitor/core";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";

/**
 * Haptic cues (contracts §139.2): `tap` when a scan is recognised, `success` after an answer, a
 * status change, a sent report or a part taken, `warning` when a scan is refused, `notice` when
 * a notification banner appears (contracts §175.5: a full vibration, felt through a glove or a
 * holster, not a Taptic tick). Native: the Haptics plugin; the web: `navigator.vibrate` where it
 * exists (Android browsers), nothing elsewhere. Never throws and never needs to be awaited.
 */
export type HapticCue = "tap" | "success" | "warning" | "notice";

/** Vibration patterns for browsers that have `navigator.vibrate` (milliseconds). */
const WEB_PATTERNS: Record<HapticCue, number | number[]> = {
  tap: 15,
  success: [20, 40, 20],
  warning: [70],
  notice: [200, 100, 200],
};

/** The native `notice`: a plain 300 ms vibration (the plugin's own default length, stated). */
const NOTICE_NATIVE_MS = 300;

/** Fires the cue and forgets it; a refusal of the platform is swallowed. */
export function haptic(cue: HapticCue): void {
  void playHaptic(cue).catch(() => undefined);
}

/** The cue as a promise (tests); resolves whatever the platform does. */
export async function playHaptic(cue: HapticCue): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    if (cue === "tap") await Haptics.impact({ style: ImpactStyle.Light });
    else if (cue === "notice") await Haptics.vibrate({ duration: NOTICE_NATIVE_MS });
    else {
      await Haptics.notification({
        type: cue === "success" ? NotificationType.Success : NotificationType.Warning,
      });
    }
    return;
  }
  const nav = (globalThis as { navigator?: { vibrate?: (p: number | number[]) => boolean } })
    .navigator;
  if (nav && typeof nav.vibrate === "function") nav.vibrate(WEB_PATTERNS[cue]);
}
