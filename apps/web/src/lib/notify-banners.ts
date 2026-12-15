// The banners and the streamed ids of the open app (contracts §175.3, §175.4). One store for the page,
// React-free and read through `useSyncExternalStore`: the banner host (`shell/NotifyBanners.tsx`)
// fills it from the notification stream, the bell (`useUnreadCount`) reads the streamed ids, so a
// notification counts the moment it arrives and once more never when the replica's row follows.
// Everything is by notification id: one id is one banner, one count.
//
// It imports nothing of the app (`notifications.tsx` imports it): the host decides what a frame is
// worth (a kind this build knows, new since the screen was shown) and tells the store.

import { useSyncExternalStore } from "react";

/** A banner leaves by itself after this long (paused while pressed, hovered or focused). */
export const BANNER_MS = 8_000;
/** Banners shown at once; the rest are one «+N more» line. */
export const BANNERS_SHOWN = 3;
/** Ids that had a banner in this page's life: the same id never gets a second one. */
export const BANNERS_SEEN_MAX = 500;
/** A streamed id counts in the bell this long if the replica's row never arrives. */
export const STREAM_COUNT_MS = 120_000;
/** A frame this much older than the moment the screen was shown is not «new» (clock skew, a restore). */
export const FRESH_SLACK_MS = 2_000;

/** Whether a frame created at `createdAt` (server time) is new for a screen shown at `shownSince`. */
export function isFresh(createdAt: number, shownSince: number): boolean {
  return createdAt >= shownSince - FRESH_SLACK_MS;
}

export interface Banner {
  id: string;
  /** The site's name, small above the line. */
  title: string | null;
  text: string;
  /** A path inside the app; `/notifications` when the frame had none. */
  link: string;
}

export interface BannerFrame {
  id: string;
  title: string | null;
  text: string;
  link: string | null;
}

interface Snapshot {
  /** Newest first. */
  banners: readonly Banner[];
  /** The ids streamed to this page that the replica may not hold yet. */
  streamed: readonly string[];
}

const EMPTY: Snapshot = { banners: [], streamed: [] };

export class NotifyStore {
  private snap: Snapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** Insertion order is the eviction order. */
  private readonly seen = new Set<string>();
  private readonly expiry = new Map<string, ReturnType<typeof setTimeout>>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.snap;

  private set(next: Snapshot): void {
    this.snap = next;
    for (const listener of [...this.listeners]) listener();
  }

  /**
   * A frame arrived. It always counts in the bell until the replica's row follows (or
   * `STREAM_COUNT_MS`); it gets a banner only when `banner` says so and its id had none yet.
   * Returns whether a banner was put up now — the host chimes and vibrates for that, and only that.
   */
  receive(frame: BannerFrame, banner: boolean): boolean {
    let { banners, streamed } = this.snap;
    if (!streamed.includes(frame.id)) {
      streamed = [...streamed, frame.id];
      this.expiry.set(
        frame.id,
        setTimeout(() => this.settle([frame.id]), STREAM_COUNT_MS),
      );
    }
    let shown = false;
    if (banner && !this.seen.has(frame.id)) {
      shown = true;
      this.seen.add(frame.id);
      if (this.seen.size > BANNERS_SEEN_MAX) {
        const oldest = this.seen.values().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
      banners = [
        {
          id: frame.id,
          title: frame.title,
          text: frame.text,
          link: frame.link ?? "/notifications",
        },
        ...banners,
      ];
    }
    if (banners !== this.snap.banners || streamed !== this.snap.streamed) {
      this.set({ banners, streamed });
    }
    return shown;
  }

  /** The replica holds these rows now (or the count's time is up): they stop counting here. */
  settle(ids: readonly string[]): void {
    const drop = new Set(ids);
    const streamed = this.snap.streamed.filter((id) => !drop.has(id));
    for (const id of ids) {
      const timer = this.expiry.get(id);
      if (timer) clearTimeout(timer);
      this.expiry.delete(id);
    }
    if (streamed.length !== this.snap.streamed.length) {
      this.set({ banners: this.snap.banners, streamed });
    }
  }

  dismiss(id: string): void {
    const banners = this.snap.banners.filter((b) => b.id !== id);
    if (banners.length !== this.snap.banners.length) {
      this.set({ banners, streamed: this.snap.streamed });
    }
  }

  dismissAll(): void {
    if (this.snap.banners.length > 0) this.set({ banners: [], streamed: this.snap.streamed });
  }

  /** The person's page is gone (sign-out, another person, unmount): nothing of theirs stays. */
  reset(): void {
    for (const timer of this.expiry.values()) clearTimeout(timer);
    this.expiry.clear();
    this.seen.clear();
    if (this.snap !== EMPTY) this.set(EMPTY);
  }
}

/** The page's store. */
export const notifyStore = new NotifyStore();

export function useNotifyBanners(): readonly Banner[] {
  return useSyncExternalStore(notifyStore.subscribe, notifyStore.getSnapshot).banners;
}

/** The ids streamed to this page whose rows the replica may not hold yet. */
export function useStreamedIds(): readonly string[] {
  return useSyncExternalStore(notifyStore.subscribe, notifyStore.getSnapshot).streamed;
}
