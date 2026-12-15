// Local notifications after a background round (contracts §139.5), in the phone app only. The
// shell keeps the set of the person's unread notifications it has «seen» — everything there while
// the app is visible counts as seen — and after each background round posts what is new since,
// one local notification per item with the record's address (the daily job's batch kinds one per
// kind, §194); a tap on one navigates there. The
// permission is asked once after sign-in. Real push stays with П5: the OS grants the round (§13).

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import {
  canNotifyLocally,
  ensureLocalNotificationPermission,
  onLocalNotificationOpened,
  postLocalNotifications,
} from "@lkup/mobile";
import { useCallback, useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { collapseRound } from "../lib/collapse-notes.ts";
import {
  newUnread,
  notificationHref,
  unreadIdsOf,
  useNotifications,
  useNotificationText,
} from "../lib/notifications.tsx";
import { useSync } from "../sync/context.tsx";

/** The title of every local notification: the app's name (the body is the notification's line). */
const TITLE = "LineKeeper Up";

/** Renders nothing; mounted by the shell while a person is signed in. */
export function LocalNotes() {
  const sync = useSync();
  const navigate = useNavigate();
  const text = useNotificationText();
  const list = useNotifications();
  const seen = useRef<Set<string>>(new Set());
  const native = canNotifyLocally();
  const { t } = useLingui();
  const overdueCount = useCallback(
    (count: number) =>
      t`${plural(count, { one: "# work order is overdue", other: "# work orders are overdue" })}`,
    [t],
  );

  // Whatever is unread while the app is visible has been seen: it is never posted later.
  useEffect(() => {
    if (!native) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    seen.current = new Set(list.filter((n) => n.fields.read_at == null).map((n) => n.entity_id));
  }, [list, native]);

  // The permission, once per sign-in; the OS remembers a refusal.
  useEffect(() => {
    if (!native || !sync.signedIn) return;
    void ensureLocalNotificationPermission();
  }, [native, sync.signedIn]);

  // After a background round: the new unread ones, as local notifications.
  const node = sync.node;
  const personId = sync.personId;
  const onRound = sync.onBackgroundRound;
  useEffect(() => {
    if (!native || !node || !onRound) return;
    return onRound((ok) => {
      if (!ok) return;
      const now = unreadIdsOf(node.view(), personId);
      const fresh = newUnread(seen.current, now);
      seen.current = now;
      if (fresh.length === 0) return;
      const view = node.view();
      const round = fresh.flatMap((id) => {
        const n = view.get("notification", id);
        if (!n || n.cls !== "editable") return [];
        return [{ id, kind: String(n.fields.kind), body: text(n), href: notificationHref(n) }];
      });
      // The daily job's batch kinds post one note each, never one per row (contracts §194).
      const notes = collapseRound(round, overdueCount).map((n) => ({ ...n, title: TITLE }));
      void postLocalNotifications(notes);
    });
  }, [native, node, personId, onRound, text, overdueCount]);

  // A tap on a posted notification opens its record.
  useEffect(() => {
    if (!native) return;
    return onLocalNotificationOpened((href) => navigate(href));
  }, [native, navigate]);

  return null;
}
