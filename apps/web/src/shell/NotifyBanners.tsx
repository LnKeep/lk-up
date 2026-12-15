// The open app shows a notification at once (contracts §175): this host reads the notification
// stream while the page is shown, puts each new frame in the page's store (the bell counts it, a banner
// shows it) and draws the banners at the top under the rail. A tap opens the record, removes the banner
// and marks the row read when the replica has it; a banner leaves by itself after eight seconds, by
// its ✕ or by a swipe. It never takes focus. Mounted by the shell (and by a station's frame) while a
// person is signed in and the device is not locked, keyed by the person: nothing of one person's page
// outlives their sign-out. A banner that is put up chimes and vibrates (`lib/notify-alert.ts`); with
// Banners in the app off, a frame is only counted (and acked by the stream client).

import { Plural, useLingui } from "@lingui/react/macro";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import { isNotificationKind, useMarkRead } from "../lib/notifications.tsx";
import { alertNewBanner, readNotifySwitches } from "../lib/notify-alert.ts";
import {
  BANNER_MS,
  BANNERS_SHOWN,
  type Banner,
  isFresh,
  notifyStore,
  useNotifyBanners,
  useStreamedIds,
} from "../lib/notify-banners.ts";
import { useSync } from "../sync/context.tsx";
import { useStore } from "../sync/replica.ts";
import "./notify-banners.css";

/** A sideways drag past this share of the banner's width dismisses it. */
const SWIPE_SHARE = 1 / 3;
/** A pointer that moved less than this is a tap. */
const TAP_SLOP_PX = 8;

export function NotifyBanners() {
  const { t } = useLingui();
  const sync = useSync();
  const store = useStore();
  const banners = useNotifyBanners();
  const streamed = useStreamedIds();
  const { notifyLive } = sync;
  const offset = useRef(sync.clockOffsetMs);
  offset.current = sync.clockOffsetMs;

  // The stream: opened while this page is shown, closed on hidden, sign-out and unmount.
  useEffect(() => {
    if (!notifyLive) return;
    const serverNow = () => Date.now() + offset.current;
    let shownSince = serverNow();
    const handle = notifyLive({
      onShown: () => {
        shownSince = serverNow();
      },
      onFrame: (frame) => {
        // A kind this build does not know has no text to show and no row it would list.
        if (!isNotificationKind(frame.kind)) return;
        // The switches are read now, so a change in Settings applies from the next frame.
        const banner = readNotifySwitches().banners && isFresh(frame.created_at, shownSince);
        if (notifyStore.receive(frame, banner)) alertNewBanner();
      },
    });
    return () => {
      handle.close();
      notifyStore.reset();
    };
  }, [notifyLive]);

  // The replica caught up: a streamed id stops counting here, a banner whose row is read elsewhere goes.
  useEffect(() => {
    if (!store) return;
    const held = streamed.filter((id) => store.get("notification", id) !== undefined);
    if (held.length > 0) notifyStore.settle(held);
    for (const banner of banners) {
      const row = store.get("notification", banner.id);
      if (row?.cls === "editable" && row.fields.read_at != null) notifyStore.dismiss(banner.id);
    }
  }, [store, streamed, banners]);

  const shown = banners.slice(0, BANNERS_SHOWN);
  const more = banners.length - shown.length;
  const host = (
    <section className="notify-banners" aria-label={t`New notifications`} aria-live="polite">
      {shown.map((banner) => (
        <BannerItem key={banner.id} banner={banner} />
      ))}
      {more > 0 ? (
        <Link
          to="/notifications"
          className="notify-banners__more on-board"
          data-testid="notify-more"
          onClick={() => notifyStore.dismissAll()}
        >
          <Plural value={more} one="+# more" other="+# more" />
        </Link>
      ) : null}
    </section>
  );
  // On the body: no stacking context of the page holds it under the rail or the tab bar.
  return typeof document === "undefined" ? host : createPortal(host, document.body);
}

function BannerItem({ banner }: { banner: Banner }) {
  const { t } = useLingui();
  const store = useStore();
  const { markRead } = useMarkRead();
  const root = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [dx, setDx] = useState(0);
  const drag = useRef<{ x: number; moved: boolean } | null>(null);
  /** The last gesture moved: the click that follows it is not a tap. */
  const swiped = useRef(false);
  const left = useRef(BANNER_MS);
  const paused = hovered || focused || pressed;

  // The eight seconds run only while nobody holds the banner; what is left survives a pause.
  useEffect(() => {
    if (paused) return;
    const started = Date.now();
    const timer = setTimeout(() => notifyStore.dismiss(banner.id), left.current);
    return () => {
      clearTimeout(timer);
      left.current = Math.max(0, left.current - (Date.now() - started));
    };
  }, [paused, banner.id]);

  const open = useCallback(() => {
    notifyStore.dismiss(banner.id);
    const row = store?.get("notification", banner.id);
    // A row the sync has not brought yet stays unread in the list.
    if (row?.cls === "editable") void markRead(row);
  }, [banner.id, store, markRead]);

  const finish = (event: ReactPointerEvent) => {
    const gesture = drag.current;
    drag.current = null;
    setPressed(false);
    if (!gesture) return;
    const width = root.current?.getBoundingClientRect().width || 300;
    const travelled = event.clientX - gesture.x;
    if (event.type === "pointerup" && Math.abs(travelled) > width * SWIPE_SHARE) {
      notifyStore.dismiss(banner.id);
    } else {
      setDx(0);
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the swipe is an extra way to dismiss; the ✕ and the link are the controls
    <div
      ref={root}
      className="notify-banner on-board"
      data-testid="notify-banner"
      style={
        dx === 0
          ? undefined
          : { transform: `translateX(${dx}px)`, opacity: 1 - Math.min(0.6, Math.abs(dx) / 400) }
      }
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        setHovered(false);
        setPressed(false);
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPointerDown={(event) => {
        drag.current = { x: event.clientX, moved: false };
        swiped.current = false;
        setPressed(true);
      }}
      onPointerMove={(event) => {
        const gesture = drag.current;
        if (!gesture) return;
        const travelled = event.clientX - gesture.x;
        if (!gesture.moved && Math.abs(travelled) < TAP_SLOP_PX) return;
        gesture.moved = true;
        swiped.current = true;
        setDx(travelled);
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
    >
      <Link
        to={banner.link}
        className="notify-banner__body"
        onClick={(event) => {
          if (swiped.current) {
            event.preventDefault();
            return;
          }
          open();
        }}
      >
        {banner.title ? <span className="notify-banner__site">{banner.title}</span> : null}
        <span className="notify-banner__text">{banner.text}</span>
      </Link>
      <button
        type="button"
        className="notify-banner__dismiss"
        aria-label={t`Dismiss`}
        onClick={() => notifyStore.dismiss(banner.id)}
      >
        <span aria-hidden="true">✕</span>
      </button>
    </div>
  );
}
