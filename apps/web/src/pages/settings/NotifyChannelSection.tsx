// Settings → My notifications → **How this device is reached** (contracts §177): the line that says
// whether a notification finds this device when the app is closed — «Phone: local push on <network>»,
// «Phone: internet push» or «Phone: none» — and **Plant Wi-Fi**, the networks the person's sites name
// (`site.wifi_ssids`, written in Settings → Organization → Sites). The line is `notifyChannelOf`
// over the server's list of the person's connected devices (`streams` of `GET
// /api/session/notifications`, §174.5), asked on opening and every few seconds while the page is
// shown: the notification stream opens a moment after the shell does. A phone whose service runs — Android's
// (J.4, §178), the iPhone's notification extension on the plant's Wi-Fi (J.5, §180.3) — reads «local push»;
// a phone registered with the push relay (J.7, §179: the `push` field of the same answer) reads «internet
// push»; the others read «in the app only» or «none» and a browser reads «in this browser while it is
// open» — the section says so instead of promising more. On an iPhone one line from the plugin's own
// state follows the note: «Local push: not available on this build» (the build has no entitlement for the
// extension yet, every build until switch L) or «Local push: waiting for the plant's Wi-Fi».
// Under the line, **Internet push** says what the relay is for this device:
// «not set up» (no relay), «registered on this device», «this device is not registered» or «not working»
// (the relay refuses the server's key) — or, on an iPhone whose build cannot register with Apple's push
// service (§180.4: every build until the Push capability is switched on), «not available on this build»,
// whatever the relay is; a manager and an administrator also read «Push relay: set / not set», and the
// administrator is pointed to Settings → Notifications where it is set.

import { Trans, useLingui } from "@lingui/react/macro";
import { localPushState, type NotifyServiceState, pushRegistrationState } from "@lkup/mobile";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { type MyNotificationSettings, useAdminApi } from "../../lib/admin.ts";
import {
  channelRelayOf,
  channelSitesOf,
  type DevicePushState,
  notifyChannelOf,
  pushStateOf,
} from "../../lib/notify-channel.ts";
import { isNativeShell, nativePlatform } from "../../lib/server.ts";
import { useSync } from "../../sync/context.tsx";
import { useLive, useRole } from "../../sync/replica.ts";

/** How often the section asks the server again while the page is shown. */
export const STREAMS_POLL_MS = 5_000;

/** `undefined` until the first answer; `null` when the server sends no list (older than §174). */
type Streams = MyNotificationSettings["streams"] | null | undefined;
/** The same for `push` (older than §179: `null`). */
type Push = MyNotificationSettings["push"] | null | undefined;

export function NotifyChannelSection() {
  const { t } = useLingui();
  const api = useAdminApi();
  const sync = useSync();
  const role = useRole();
  const sites = useLive("site");
  const [streams, setStreams] = useState<Streams>(undefined);
  const [push, setPush] = useState<Push>(undefined);
  // This iPhone's own registration with APNs; null off the iPhone (§180.4).
  const [device, setDevice] = useState<DevicePushState | null>(null);
  // This iPhone's local push (the notification extension), from the plugin's `status().state` (§180.3).
  const [local, setLocal] = useState<NotifyServiceState | null>(null);
  const phone = isNativeShell();

  useEffect(() => {
    if (!sync.signedIn) return;
    let live = true;
    const ask = async (): Promise<void> => {
      try {
        const mine = await api.myNotifications();
        const own = await pushRegistrationState();
        const ownLocal = await localPushState();
        if (live) {
          setStreams(mine.streams ?? null);
          setPush(mine.push ?? null);
          setDevice(own);
          setLocal(ownLocal);
        }
      } catch {
        // The page's own load shows a failure; this line keeps what it knew.
      }
    };
    void ask();
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void ask();
    }, STREAMS_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api, sync.signedIn]);

  const channelSites = useMemo(() => channelSitesOf(sites), [sites]);
  // Contracts §179.6: registered = the relay works and holds this device's token (an older server sends no `push`).
  const channel = notifyChannelOf(
    streams,
    sync.node?.node_id ?? null,
    channelSites,
    channelRelayOf(push),
  );
  const names = channel.ssids.join(", ");
  const named = channelSites
    .filter((site) => site.ssids.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
  const canName = role === "admin" || role === "manager";

  let line: string;
  let note: string;
  if (!phone) {
    // A browser holds an app stream or nothing: web push is the relay's ground (§175.1 (e)).
    line = channel.appOpen ? t`In this browser while it is open` : t`This browser: not connected`;
    note = t`While this page is open and in front, notifications show here as banners. Otherwise they wait in the notification list.`;
  } else if (channel.kind === "local") {
    line = names ? t`Phone: local push on ${names}` : t`Phone: local push`;
    note = t`This phone keeps a connection to the server on the plant's Wi-Fi, so notifications reach it without internet.`;
  } else if (channel.kind === "internet") {
    line = t`Phone: internet push`;
    note = t`When the app is closed, notifications reach this phone through the internet.`;
  } else {
    line = channel.appOpen ? t`Phone: in the app only` : t`Phone: none`;
    note =
      nativePlatform() === "android"
        ? t`Notifications reach this phone while the app is open, and when it syncs. The phone service that brings them while the app is closed is not running: open the app, and allow notifications and background use when it asks.`
        : t`Notifications reach this phone while the app is open, and when it syncs.`;
  }

  // The iPhone's own word on the extension, under the note: «not available on this build» is a fact about
  // this version of the app; «waiting» is the normal state away from the plant's Wi-Fi (not while the
  // server still shows the extension connected).
  let localLine = "";
  let localNote = "";
  if (phone && local === "unavailable") {
    localLine = t`Local push: not available on this build`;
    localNote = t`This version of the app cannot keep a connection to the plant's server while the app is closed yet. Nothing else is affected.`;
  } else if (phone && local === "waiting" && channel.kind !== "local") {
    localLine = t`Local push: waiting for the plant's Wi-Fi`;
    localNote = t`When this phone joins a Wi-Fi network named for your site, notifications reach it there within seconds, even with the app closed.`;
  }

  // What the relay is for this device, once the server has said (`push` absent: nothing to say) — and
  // «not available on this build» when the iPhone says its build cannot register at all.
  const relayState = pushStateOf(push);
  const pushState = pushStateOf(push, device);
  let pushLine = "";
  let pushNote: ReactNode = null;
  if (pushState === "unavailable") {
    pushLine = t`Internet push: not available on this build`;
    pushNote = t`This version of the app cannot receive notifications through the internet yet. Nothing else is affected.`;
  } else if (pushState === "off") {
    pushLine = t`Internet push: not set up`;
    pushNote = t`Without a push relay a notification reaches this device on the plant's Wi-Fi and in the app only.`;
  } else if (pushState === "error") {
    pushLine = t`Internet push: not working`;
    pushNote = t`The push relay refuses the server's key, so nothing is sent through it. An administrator can fix it under Settings → Notifications.`;
  } else if (pushState === "registered") {
    pushLine = t`Internet push: registered on this device`;
    pushNote = t`When this device is away from the plant, a notification reaches it through the push relay.`;
  } else if (pushState === "unregistered") {
    pushLine = t`Internet push: this device is not registered`;
    pushNote = phone
      ? t`This phone has not registered with the push relay, so it is reached on the plant's Wi-Fi and in the app only.`
      : t`A browser does not receive push over the internet; phones do.`;
  }

  return (
    <section
      className="settings__section"
      aria-labelledby="my-channel-title"
      data-testid="notify-channel-section"
    >
      <h2 id="my-channel-title" className="settings__title">
        <Trans>How this device is reached</Trans>
      </h2>
      {streams === undefined ? (
        <p className="ui-muted" aria-live="polite">
          <Trans>Loading…</Trans>
        </p>
      ) : (
        <>
          <p
            className="notify-channel__line"
            data-testid="notify-channel"
            data-kind={channel.kind}
            data-app-open={channel.appOpen}
          >
            {line}
          </p>
          <p className="ui-muted settings__note">{note}</p>
          {localLine !== "" ? (
            <>
              <p className="notify-channel__line" data-testid="notify-local" data-state={local}>
                {localLine}
              </p>
              <p className="ui-muted settings__note">{localNote}</p>
            </>
          ) : null}
          {pushState !== null ? (
            <>
              <p className="notify-channel__line" data-testid="notify-push" data-state={pushState}>
                {pushLine}
              </p>
              <p className="ui-muted settings__note">{pushNote}</p>
              {canName && relayState !== null ? (
                <p className="ui-muted settings__note" data-testid="push-relay-line">
                  {relayState === "off" ? t`Push relay: not set` : t`Push relay: set`}
                  {role === "admin" ? (
                    <>
                      {" · "}
                      <Link to="/settings/notifications">
                        <Trans>Settings → Notifications</Trans>
                      </Link>
                    </>
                  ) : null}
                </p>
              ) : null}
            </>
          ) : null}
        </>
      )}
      <h3 className="settings__subtitle">
        <Trans>Plant Wi-Fi</Trans>
      </h3>
      {named.length > 0 ? (
        <ul className="notify-channel__sites" data-testid="plant-wifi">
          {named.map((site) => (
            <li key={site.name}>
              <span className="notify-channel__site">{site.name}</span>{" "}
              <span className="ui-mono">{site.ssids.join(", ")}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="ui-muted settings__note" data-testid="plant-wifi-none">
          {canName ? (
            <Trans>
              No plant Wi-Fi is named yet. Add it under{" "}
              <Link to="/settings/organization">Settings → Organization → Sites</Link>.
            </Trans>
          ) : (
            <Trans>
              No plant Wi-Fi is named yet. An administrator adds it under Settings → Organization →
              Sites.
            </Trans>
          )}
        </p>
      )}
    </section>
  );
}
