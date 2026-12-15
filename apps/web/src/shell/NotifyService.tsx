// The phone service for the notification stream, from the shell's side (contracts §178.1 (b), (f), (k),
// (l), §180.3). Renders nothing until it has a question to ask. While a person is signed in on a phone
// (not a station, not a browser) it makes sure the service runs — the Android foreground service, the
// iPhone's notification extension on the plant's Wi-Fi — after the permission to notify, with a phone
// token minted for this person on this server (on the iPhone only when this build can run the extension:
// otherwise nothing is minted and nothing is shown here); tells it whether the page is in front (so it
// stays quiet while the app shows its own banners); routes a tap on one of its notifications to the
// record; stops it when the shell stops being active (sign-out, a forgotten server, a station); and, on
// Android, once asks to leave battery optimisation. The iPhone's extension is told the Wi-Fi networks of
// the person's sites (`site.wifi_ssids`, §177) and again whenever that list changes. The rules are
// `lib/notify-service.ts`; the service is native (`apps/mobile`).
//
// On the iPhone (contracts §180.4, J.7d) it also registers the phone with APNs after sign-in (not a
// station) and sends the token to the server (`lib/push-register.ts` — nothing happens on a build that
// cannot register), and it routes a tap on a push to the record, or to Home when the push came from
// another server.

import { Trans, useLingui } from "@lingui/react/macro";
import {
  ensureLocalNotificationPermission,
  hasNotifyService,
  hasPushRegistration,
  notifyServiceStatus,
  onNotifyOpened,
  requestNotifyBatteryExemption,
  setNotifyForeground,
  stopNotifyService,
} from "@lkup/mobile";
import { Button, Dialog } from "@lkup/ui";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { channelSitesOf, plantSsidsOf } from "../lib/notify-channel.ts";
import {
  batteryAsked,
  ensureNotifyService,
  markBatteryAsked,
  mintPhoneToken,
  nativeNotifyService,
  plantNameOf,
  shouldAskBattery,
} from "../lib/notify-service.ts";
import { nativePushPort, pushTapTarget, registerPushDevice } from "../lib/push-register.ts";
import { getServerBase } from "../lib/server.ts";
import { useSync } from "../sync/context.tsx";
import { fieldString, useLive } from "../sync/replica.ts";

function pageShown(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** Renders nothing off the phones; the battery question (Android) when it is time. */
export function NotifyService() {
  const { t } = useLingui();
  const sync = useSync();
  const navigate = useNavigate();
  const organization = fieldString(useLive("org")[0], "name");
  const sites = useLive("site");
  const plant = plantNameOf(
    organization,
    sites.map((site) => fieldString(site, "name") ?? ""),
  );
  const personId = sync.personId;
  const active = hasNotifyService() && sync.signedIn && personId !== null && !sync.station;
  // The iPhone: also APNs (contracts §180.4), and the networks its local push starts on (§180.3).
  const iphone = hasPushRegistration() && sync.signedIn && personId !== null && !sync.station;
  // The extension matches the networks of the person's sites; a changed list starts the service again.
  // Android has no use for them: its effect must not run again for a site's Wi-Fi.
  const ssidsKey = JSON.stringify(iphone ? plantSsidsOf(channelSitesOf(sites)) : []);
  const url = getServerBase();
  // Bumps each time the page comes back to the front: the service is looked at again (an older
  // server, a stop for a reason, a service the system ended — one request each time, never a loop).
  const [shown, setShown] = useState(0);
  const [askBattery, setAskBattery] = useState(false);

  // Whatever the shell stops being active for — sign-out, a forgotten server, a station — the
  // service goes and its token with it. (The server also ends the token with the session.)
  useEffect(() => {
    if (!active) return;
    return () => {
      void stopNotifyService().catch(() => undefined);
    };
  }, [active]);

  // The page in front: the service is quiet; out of front (or gone): it posts again.
  useEffect(() => {
    if (!active) return;
    const report = (): void => {
      void setNotifyForeground(pageShown()).catch(() => undefined);
    };
    const changed = (): void => {
      report();
      if (pageShown()) setShown((n) => n + 1);
    };
    report();
    document.addEventListener("visibilitychange", changed);
    return () => {
      document.removeEventListener("visibilitychange", changed);
      void setNotifyForeground(false).catch(() => undefined);
    };
  }, [active]);

  // A tap on a notification of the service (Android) or on a push (iPhone) opens its record; a push
  // from another server than this one opens Home.
  useEffect(() => {
    if (!active && !iphone) return;
    return onNotifyOpened((link, instanceId) => {
      if (instanceId === undefined) {
        navigate(link);
        return;
      }
      void pushTapTarget(link, instanceId).then((target) => navigate(target));
    });
  }, [active, iphone, navigate]);

  // The iPhone registers with APNs once per launch and session, and again for a new token. A build
  // that cannot (no push capability yet) posts nothing and shows nothing.
  useEffect(() => {
    if (!iphone || personId === null || url === "") return;
    let live = true;
    void registerPushDevice({ ...nativePushPort, current: () => live }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [iphone, personId, url]);

  // Start or refresh the service; once it runs, the one question about the battery. On the iPhone
  // `ensureNotifyService` mints nothing for a build that cannot run the extension (`unavailable`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` is the trigger, not an input
  useEffect(() => {
    // Not from behind the screen: Android refuses a foreground start the app makes from the background
    // (and the iPhone's lease is the page's to raise).
    if (!active || personId === null || url === "" || !pageShown()) return;
    let live = true;
    void (async () => {
      try {
        const result = await ensureNotifyService({
          port: nativeNotifyService,
          allowed: ensureLocalNotificationPermission,
          mint: () => mintPhoneToken(),
          url,
          person: personId,
          plantName: plant,
          ...(iphone ? { ssids: JSON.parse(ssidsKey) as string[] } : {}),
          current: () => live,
        });
        if (!live || (result.kind !== "started" && result.kind !== "resumed")) return;
        if (shouldAskBattery(await notifyServiceStatus(), batteryAsked())) setAskBattery(true);
      } catch {
        // The plugin or the system said no: the app works as before, with its own banners.
      }
    })();
    return () => {
      live = false;
    };
  }, [active, iphone, personId, url, plant, shown, ssidsKey]);

  if (!askBattery) return null;
  const answer = (allow: boolean): void => {
    markBatteryAsked();
    setAskBattery(false);
    if (allow) void requestNotifyBatteryExemption().catch(() => undefined);
  };
  return (
    <Dialog
      title={t`Keep notifications coming when the app is closed`}
      onClose={() => answer(false)}
      closeLabel={t`Not now`}
      data-testid="battery-dialog"
      actions={
        <>
          <Button variant="primary" onClick={() => answer(true)} data-testid="battery-allow">
            <Trans>Allow</Trans>
          </Button>
          <Button onClick={() => answer(false)} data-testid="battery-later">
            <Trans>Not now</Trans>
          </Button>
        </>
      }
    >
      <p>
        <Trans>
          LineKeeper Up keeps a connection to your plant's server so a new work order reaches this
          phone within seconds, even when the app is closed. Android may stop that connection to
          save battery. Allow LineKeeper Up to run in the background when the phone asks.
        </Trans>
      </p>
      <p className="ui-muted">
        <Trans>
          On Xiaomi, Huawei, OPPO and Samsung phones, also set LineKeeper Up to "Autostart" or "No
          restrictions" in the phone's battery or app settings.
        </Trans>
      </p>
    </Dialog>
  );
}
