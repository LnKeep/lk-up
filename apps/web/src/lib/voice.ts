// Voice notes (contracts §161): the recorder's rules, apart from the component so they can be tested
// without a microphone. The recording is a file like a photo — `attach` with kind `audio`.

/** The longest take; the recorder stops itself there (a forgotten recording cannot fill the disk). */
export const VOICE_MAX_SECONDS = 180;
/** Speech, not music: about 0.7 MB for the longest take, far under the smallest file limit (1 MB). */
export const VOICE_BITS_PER_SECOND = 32_000;
/** The recorder hands over what it has every second, so the running size is known. */
export const VOICE_TIMESLICE_MS = 1000;

/**
 * What to ask the recorder for, in order: MP4 first because it plays on every phone and desktop the
 * plant has (Safari and the iPhone app's web view write nothing else); WebM from Chrome and Ogg from
 * Firefox when MP4 is not offered. The server keeps exactly these three containers (`file-type.ts`).
 */
export const VOICE_CANDIDATES = [
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
] as const;

export const VOICE_TYPES = ["audio/mp4", "audio/webm", "audio/ogg"] as const;
export type VoiceType = (typeof VOICE_TYPES)[number];

/** `audio/webm;codecs=opus` → `audio/webm`: the type a note is stored and queued with. */
export function bareType(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase();
}

/** The note's container when the bare type is one the server keeps, else null. */
export function voiceTypeOf(mime: string): VoiceType | null {
  const bare = bareType(mime);
  return (VOICE_TYPES as readonly string[]).includes(bare) ? (bare as VoiceType) : null;
}

/**
 * The first candidate the browser says it can record; "" (let the browser choose, then check what it
 * made) when it says none or cannot say.
 */
export function pickVoiceType(isSupported?: (mime: string) => boolean): string {
  if (typeof isSupported !== "function") return "";
  return VOICE_CANDIDATES.find((mime) => isSupported(mime)) ?? "";
}

/**
 * Whether this browser can record: a microphone API and a recorder. Asked without touching the
 * microphone and without a permission prompt (contracts §161.2: nothing asks until the tap on Record).
 */
export function voiceSupported(): boolean {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  const recorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
  return typeof recorder === "function" && typeof nav?.mediaDevices?.getUserMedia === "function";
}

/** The `isTypeSupported` of this browser's recorder, or undefined. */
export function recorderSupports(): ((mime: string) => boolean) | undefined {
  const recorder = (globalThis as { MediaRecorder?: { isTypeSupported?: (m: string) => boolean } })
    .MediaRecorder;
  const fn = recorder?.isTypeSupported;
  return typeof fn === "function" ? (mime) => fn.call(recorder, mime) : undefined;
}

/** `7` → `0:07`, `125` → `2:05`. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

/** Why the microphone could not be opened. */
export type MicFailure = "blocked" | "none" | "other";

/**
 * `getUserMedia`'s refusals in words the screen can use: the person or the system said no
 * (`NotAllowedError`, `SecurityError`), there is no microphone (`NotFoundError`), anything else.
 */
export function micFailure(error: unknown): MicFailure {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "blocked";
  }
  if (
    name === "NotFoundError" ||
    name === "DevicesNotFoundError" ||
    name === "OverconstrainedError"
  ) {
    return "none";
  }
  return "other";
}

/** Why a take ended before the person pressed Stop. */
export type StopReason = "stopped" | "limit" | "size" | "interrupted";

/** Room left for the chunk that is still on its way when the size cap ends a take. */
export const VOICE_SIZE_MARGIN_BYTES = 64 * 1024;

/**
 * Whether the take has to end now: the clock reached the cap, or the running size is within a
 * chunk of the organization's file limit (contracts §74.1). The clock wins when both hold.
 */
export function mustStop(seconds: number, bytes: number, maxBytes: number): StopReason | null {
  if (seconds >= VOICE_MAX_SECONDS) return "limit";
  if (bytes + VOICE_SIZE_MARGIN_BYTES >= maxBytes) return "size";
  return null;
}
