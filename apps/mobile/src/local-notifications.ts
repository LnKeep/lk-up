import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";

/**
 * Local notifications after a background round (contracts §139.5): the phone app posts one per
 * notification a background sync brought in, with the record's address in `extra.href`; a tap on
 * it hands that address to the web app. Native only: on the web nothing is posted and no
 * permission is asked. Not push — the OS grants the round (§13).
 *
 * Contracts §176: the same plugin also holds reminders for moments ahead (a work order or a PM
 * date the replica knows). `syncScheduledNotifications` makes the phone's pending set equal to
 * the plan — it cancels what is no longer planned and schedules the rest — so they ring with no
 * server and no network. Those notes carry `extra.due` and are the only ones it ever cancels.
 */
export interface LocalNote {
  /** The notification's ulid: the same note posts the same id again. */
  key: string;
  title: string;
  body: string;
  /** The in-app address to open on a tap (`/work-orders/<id>`). */
  href: string;
}

/** True inside the iOS/Android shells. */
export function canNotifyLocally(): boolean {
  return Capacitor.isNativePlatform();
}

/**
 * A stable 31-bit id for a note's key (FNV-1a over its UTF-16 units, the sign bit cleared): the
 * plugin takes Java/Swift ints and the same ulid must map to the same notification.
 */
export function localNotificationId(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash & 0x7fffffff;
}

/** The answer being waited for, so two callers at one moment (§139.5 and §176) share one prompt. */
let asking: Promise<boolean> | null = null;

async function askForPermission(): Promise<boolean> {
  try {
    const now = await LocalNotifications.checkPermissions();
    if (now.display === "granted") return true;
    if (now.display === "denied") return false;
    const asked = await LocalNotifications.requestPermissions();
    return asked.display === "granted";
  } catch {
    return false;
  }
}

/**
 * Asks once for the permission to notify (the OS remembers the answer); true when granted. On the
 * web, or when the plugin refuses, false. Callers at the same moment get the same answer.
 */
export function ensureLocalNotificationPermission(): Promise<boolean> {
  if (!canNotifyLocally()) return Promise.resolve(false);
  asking ??= askForPermission().finally(() => {
    asking = null;
  });
  return asking;
}

/** Posts the notes at once; nothing on the web, nothing for an empty list; a refusal is swallowed. */
export async function postLocalNotifications(notes: readonly LocalNote[]): Promise<void> {
  if (!canNotifyLocally() || notes.length === 0) return;
  try {
    await LocalNotifications.schedule({
      notifications: notes.map((n) => ({
        id: localNotificationId(n.key),
        title: n.title,
        body: n.body,
        extra: { href: n.href },
      })),
    });
  } catch {
    // The plugin or the OS said no (permission, a limit): the in-app list still has them.
  }
}

/**
 * Listens for a tap on a posted notification and hands its `href` on. Returns the unsubscribe;
 * on the web it listens to nothing.
 */
export function onLocalNotificationOpened(listener: (href: string) => void): () => void {
  if (!canNotifyLocally()) return () => undefined;
  const handle = LocalNotifications.addListener("localNotificationActionPerformed", (event) => {
    const href = (event.notification.extra as { href?: unknown } | undefined)?.href;
    if (typeof href === "string" && href.startsWith("/")) listener(href);
  });
  return () => {
    handle.then((h) => h.remove()).catch(() => undefined);
  };
}

// ——— Reminders for moments ahead (contracts §176) ———

/** A reminder for a moment ahead: a note, and the instant it should ring. */
export interface ScheduledNote extends LocalNote {
  /** Unix ms on this device's clock. */
  at: number;
}

/** The part of the plugin the scheduler uses; `LocalNotifications` satisfies it, tests pass a fake. */
export interface SchedulePlugin {
  getPending(): Promise<{ notifications: ReadonlyArray<{ id: number; extra?: unknown }> }>;
  cancel(options: { notifications: Array<{ id: number }> }): Promise<unknown>;
  schedule(options: {
    notifications: Array<{
      id: number;
      title: string;
      body: string;
      schedule: { at: Date; allowWhileIdle: boolean };
      sound?: string;
      extra: { href: string; due: 1; sig: string };
    }>;
  }): Promise<unknown>;
}

/** What the scheduler needs from the world; the defaults are the real plugin and clock. */
export interface SchedulerEnv {
  native(): boolean;
  /** The permission, asked if it was never asked (one prompt for every caller). */
  granted(): Promise<boolean>;
  plugin: SchedulePlugin;
  now(): number;
}

const realEnv: SchedulerEnv = {
  native: canNotifyLocally,
  granted: ensureLocalNotificationPermission,
  plugin: LocalNotifications,
  now: () => Date.now(),
};

/** iOS refuses a whole `schedule` call over one note that is not after now: stay this far ahead. */
export const MIN_AHEAD_MS = 5_000;

/** The sound a note with the switch on asks for: no such file, so the system's default plays. */
const DEFAULT_SOUND = "default";

/** True for a note this module scheduled (`extra.due`); anything else is never touched. */
function isDueNote(extra: unknown): extra is { due: 1; sig?: unknown } {
  return typeof extra === "object" && extra !== null && (extra as { due?: unknown }).due === 1;
}

/** What makes a scheduled note different from another with the same id: when, words, link, sound. */
function signatureOf(note: ScheduledNote, sound: boolean): string {
  return [Math.round(note.at), note.title, note.body, note.href, sound ? "s" : "q"].join("\u001f");
}

export interface ScheduleDiff {
  /** Ids of pending notes of ours to cancel: no longer planned, or changed. */
  cancel: number[];
  /** Planned notes to schedule: not pending, or changed. */
  schedule: Array<{ id: number; sig: string; note: ScheduledNote }>;
}

/**
 * The difference between the plan and what is pending (contracts §176.1 (d)). Ours = pending notes
 * with `extra.due`; a planned note is *unchanged* when an id of ours has the same signature. Two
 * planned notes with one id: the first wins.
 */
export function diffScheduled(
  planned: readonly ScheduledNote[],
  pending: ReadonlyArray<{ id: number; extra?: unknown }>,
  sound: boolean,
): ScheduleDiff {
  const ours = new Map<number, unknown>();
  for (const p of pending) if (isDueNote(p.extra)) ours.set(p.id, p.extra.sig);
  const want = new Map<number, { id: number; sig: string; note: ScheduledNote }>();
  for (const note of planned) {
    const id = localNotificationId(note.key);
    if (!want.has(id)) want.set(id, { id, sig: signatureOf(note, sound), note });
  }
  const cancel: number[] = [];
  for (const [id, sig] of ours) {
    const wanted = want.get(id);
    if (!wanted || wanted.sig !== sig) cancel.push(id);
  }
  const schedule = [...want.values()].filter((w) => ours.get(w.id) !== w.sig);
  return { cancel, schedule };
}

export interface SyncResult {
  scheduled: number;
  cancelled: number;
}

/** One apply at a time: a sync after a sync, a sign-out cancel after a plan, in the order asked. */
let queue: Promise<unknown> = Promise.resolve();

function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * Makes the phone's reminders equal to `notes` (contracts §176.1 (d)): cancels the ones of ours
 * that are no longer planned or changed, schedules the new and changed ones, one call each so a
 * refusal loses only itself, and leaves the rest alone. With `sound` off a note carries no sound
 * (silent on iOS). Native only, and only with the permission; never rejects. Applies run one at a
 * time, in the order asked.
 */
export function syncScheduledNotifications(
  notes: readonly ScheduledNote[],
  options: { sound: boolean },
  env: SchedulerEnv = realEnv,
): Promise<SyncResult> {
  return inOrder(async () => {
    const result: SyncResult = { scheduled: 0, cancelled: 0 };
    try {
      if (!env.native() || !(await env.granted())) return result;
      const { notifications } = await env.plugin.getPending();
      const diff = diffScheduled(notes, notifications, options.sound);
      if (diff.cancel.length > 0) {
        await env.plugin.cancel({ notifications: diff.cancel.map((id) => ({ id })) });
        result.cancelled = diff.cancel.length;
      }
      for (const { id, sig, note } of diff.schedule) {
        if (note.at - env.now() < MIN_AHEAD_MS) continue;
        try {
          await env.plugin.schedule({
            notifications: [
              {
                id,
                title: note.title,
                body: note.body,
                schedule: { at: new Date(note.at), allowWhileIdle: true },
                ...(options.sound ? { sound: DEFAULT_SOUND } : {}),
                extra: { href: note.href, due: 1, sig },
              },
            ],
          });
          result.scheduled += 1;
        } catch {
          // The OS said no to this one (a limit, a bad time): the others still go.
        }
      }
    } catch {
      // The plugin is not there or refused: the list in the app is still right.
    }
    return result;
  });
}

/** Takes back every reminder of ours (a sign-out, another person, a station); nothing else is touched. */
export function cancelScheduledNotifications(env: SchedulerEnv = realEnv): Promise<number> {
  return inOrder(async () => {
    try {
      if (!env.native()) return 0;
      const { notifications } = await env.plugin.getPending();
      const ours = notifications.filter((p) => isDueNote(p.extra)).map((p) => ({ id: p.id }));
      if (ours.length === 0) return 0;
      await env.plugin.cancel({ notifications: ours });
      return ours.length;
    } catch {
      return 0;
    }
  });
}
