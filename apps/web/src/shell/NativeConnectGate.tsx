import { type AppLink, onAppLink } from "@lkup/mobile";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { resolveScan } from "../lib/asset-open.ts";
import { useAssetData, useInstanceId } from "../lib/assets.tsx";
import { usePartsEnabled } from "../lib/modules.ts";
import { usePartRefs } from "../lib/parts.tsx";
import { getServerBase, isNativeShell } from "../lib/server.ts";
import { useSync } from "../sync/context.tsx";

/** How long a label link waits for this server's instance id before it counts as unknown here. */
const INSTANCE_WAIT_MS = 3000;

/**
 * Inside the phone app nothing works before a server is chosen: an app that starts without a
 * server base is sent to `/connect` (plan 5.3). Links the phone's own camera opened (plan 5.8,
 * `onAppLink` of `@lkup/mobile`): a `lkup://connect` link (the plant or invite QR) goes to
 * `/connect`, which connects to the address it carries and, with an invite, signs in; a printed
 * label (`https://qr.linekeeper.net/a/<ulid>?s=<instance_id>`) opens the machine through the same
 * resolver as the Scan screen (`lib/asset-open.ts`), once the app can (`LabelLinkOpener`). On the
 * web the base is the page origin and no link arrives: the gate does nothing.
 */
export function NativeConnectGate({
  instanceWaitMs = INSTANCE_WAIT_MS,
}: {
  instanceWaitMs?: number;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    if (isNativeShell() && getServerBase() === "" && pathname !== "/connect") {
      navigate("/connect", { replace: true });
    }
  }, [navigate, pathname]);
  useEffect(
    () =>
      onAppLink((link: AppLink) => {
        if (link.kind === "connect") navigate("/connect", { state: { connectQr: link.qr } });
        else setLabel(link.url);
      }),
    [navigate],
  );
  return label ? (
    <LabelLinkOpener
      key={label}
      url={label}
      waitMs={instanceWaitMs}
      onDone={() => setLabel(null)}
    />
  ) : null;
}

/**
 * Opens one label link as soon as the app can: the database open, the person signed in (a link
 * that arrives signed out waits through `/sign-in` and opens after it), the device not locked.
 * A machine of this server goes straight to its page (`/assets/:id?from=scan`); anything else
 * goes to the Scan screen with the text, which shows the message the in-app scanner would. A
 * label not in the replica waits for the first sync (a fresh sign-in has no assets yet) and for
 * this server's instance id (to tell "another server" from "not synced yet"), `waitMs` at most.
 */
function LabelLinkOpener({
  url,
  waitMs,
  onDone,
}: {
  url: string;
  waitMs: number;
  onDone: () => void;
}) {
  const sync = useSync();
  const navigate = useNavigate();
  const data = useAssetData();
  const parts = usePartRefs();
  const partsEnabled = usePartsEnabled();
  const instanceId = useInstanceId();
  const [waited, setWaited] = useState(false);
  const done = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), waitMs);
    return () => clearTimeout(timer);
  }, [waitMs]);
  const { ready, signedIn, locked, updateRequired } = sync;
  const { lastSyncAt, lastError } = sync.state;
  useEffect(() => {
    if (done.current || !ready || !signedIn || locked || updateRequired) return;
    const result = resolveScan(url, {
      assets: data.assets,
      locations: data.locations,
      instanceId,
      parts,
      partsEnabled,
    });
    if ("error" in result && result.error.code === "not_found" && !waited) {
      const firstSyncPending = lastSyncAt === null && !lastError;
      if (firstSyncPending || instanceId === null) return;
    }
    done.current = true;
    onDone();
    if ("error" in result) navigate("/scan", { state: { scanned: url } });
    else navigate(result.to, { state: result.state });
  }, [
    ready,
    signedIn,
    locked,
    updateRequired,
    lastSyncAt,
    lastError,
    data.assets,
    data.locations,
    parts,
    partsEnabled,
    instanceId,
    waited,
    url,
    navigate,
    onDone,
  ]);
  return null;
}
