// **Connect device…** on an asset page (contracts §146.1, STATUS → Next H.2; an administrator): a
// dialog that makes the link of one LineKeeper On device for this asset (`POST /api/admin/lk-devices`:
// the key comes back once), then connects the device in one of two ways. In the phone app: **Scan the
// device QR** reads the QR the device shows (Settings → LineKeeper Up → Connect with the LK Up app) and
// **Open the device page** hands the device's own page — with the link and the asset's name in its
// address fragment — to the phone's browser, where the person presses Connect (`lib/lk-devices.ts`).
// Anywhere: **Copy the link**, to paste it on the device. The link lives in this dialog's state only;
// closing the dialog drops it. The page opens outside the app because it is plain http on the plant's
// network, which the app's WebView (an https origin) may not call; Capacitor hands a link to another
// host to the system browser, an iOS/Android navigation rule, not a plugin.

import { Trans, useLingui } from "@lingui/react/macro";
import { canScan, ScannerError, scanQrText } from "@lkup/mobile";
import { Button, Dialog, Field, Input, type PageMenuItem } from "@lkup/ui";
import { type ReactNode, useId, useState } from "react";
import { Link } from "react-router";
import { type MadeLkDevice, useAdminApi } from "../lib/admin.ts";
import type { AssetRow } from "../lib/asset-tree.ts";
import { assetLabel, type DeviceQr, deviceOpenUrl, parseDeviceQr } from "../lib/lk-devices.ts";
import { copyText } from "../pages/settings/ApiMcpBlock.tsx";
import { useRoleAt } from "../sync/replica.ts";
import { isSyncError } from "../sync/transport.ts";

/** The link's name is 1–80 characters (contracts §146.1). */
const NAME_MAX = 80;

/** The asset page's button and its dialog; nothing for anyone who is not an administrator. */
export function ConnectDeviceButton({ asset }: { asset: AssetRow }) {
  const role = useRoleAt(asset.site_id);
  const [open, setOpen] = useState(false);
  if (role !== "admin") return null;
  return (
    <>
      <Button onClick={() => setOpen(true)} data-testid="asset-connect-device">
        <Trans>Connect device…</Trans>
      </Button>
      {open ? <ConnectDeviceDialog asset={asset} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * The same action as the button, for the page's ⋯ menu (contracts §182.7, §183.3): the item
 * (nothing for anyone who is not an administrator) and the dialog it opens, which the page
 * renders as `element`.
 */
export function useConnectDeviceItem(asset: AssetRow): {
  items: PageMenuItem[];
  element: ReactNode;
} {
  const { t } = useLingui();
  const role = useRoleAt(asset.site_id);
  const [open, setOpen] = useState(false);
  const may = role === "admin";
  return {
    items: may
      ? [
          {
            key: "connect-device",
            label: t`Connect device…`,
            onSelect: () => setOpen(true),
            testId: "asset-connect-device",
          },
        ]
      : [],
    element:
      may && open ? <ConnectDeviceDialog asset={asset} onClose={() => setOpen(false)} /> : null,
  };
}

function ConnectDeviceDialog({ asset, onClose }: { asset: AssetRow; onClose: () => void }) {
  const { t } = useLingui();
  const api = useAdminApi();
  const nameId = useId();
  const [name, setName] = useState(asset.name.slice(0, NAME_MAX));
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeLkDevice | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [alreadyHas, setAlreadyHas] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [found, setFound] = useState<DeviceQr | null>(null);
  const [copied, setCopied] = useState(false);

  async function make(): Promise<void> {
    if (busy) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setProblem(t`Give the device a name.`);
      return;
    }
    if (trimmed.length > NAME_MAX) {
      setProblem(t`At most ${NAME_MAX} characters.`);
      return;
    }
    setBusy(true);
    setProblem(null);
    setAlreadyHas(false);
    try {
      setMade(await api.createLkDevice({ asset_id: asset.id, name: trimmed }));
    } catch (e) {
      const code = isSyncError(e) ? e.code : null;
      if (code === "asset_has_device") {
        setAlreadyHas(true);
      } else if (code === "asset_not_found") {
        setProblem(
          t`The server does not have this machine yet. Let the phone sync, then try again.`,
        );
      } else if (code === null) {
        setProblem(t`Could not reach the server. Check the connection and try again.`);
      } else {
        setProblem(t`The server refused the request (${code}).`);
      }
    } finally {
      setBusy(false);
    }
  }

  async function scan(): Promise<void> {
    if (scanning) return;
    setScanning(true);
    setProblem(null);
    try {
      const text = await scanQrText();
      if (text === null) return;
      const qr = parseDeviceQr(text);
      if (!qr) {
        setFound(null);
        setProblem(
          t`That code is not the QR of a LineKeeper On device on your network. On the device, open Settings, LineKeeper Up, Connect with the LK Up app.`,
        );
        return;
      }
      setFound(qr);
    } catch (e) {
      setFound(null);
      if (e instanceof ScannerError) {
        switch (e.reason) {
          case "permission":
            setProblem(t`Allow the camera in the phone settings to scan the QR.`);
            return;
          case "module_installing":
            setProblem(t`The scanner module is being installed. Try again in a moment.`);
            return;
          default:
            setProblem(t`Scanning is not available on this device.`);
            return;
        }
      }
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setScanning(false);
    }
  }

  if (made === null) {
    return (
      <Dialog
        title={t`Connect a LineKeeper On device`}
        onClose={onClose}
        closeLabel={t`Cancel`}
        busy={busy}
        data-testid="connect-device-dialog"
        actions={
          <>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void make()}
              data-testid="connect-device-make"
            >
              <Trans>Make the link</Trans>
            </Button>
            <Button disabled={busy} onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
          </>
        }
      >
        <p className="ui-muted settings__note">
          <Trans>
            A LineKeeper On device connected to this machine sends its stops here as downtime. LK Up
            only answers the device and never commands it. One device for each machine.
          </Trans>
        </p>
        <Field label={t`Name`} htmlFor={nameId} hint={t`How the device is listed in Settings.`}>
          <Input
            id={nameId}
            value={name}
            maxLength={NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            data-testid="connect-device-name"
          />
        </Field>
        {alreadyHas ? (
          <p className="ui-field__error" role="alert" data-testid="connect-device-has-device">
            <Trans>
              This machine already has a device.{" "}
              <Link to="/settings/lk-devices">Revoke it under LineKeeper devices</Link> to connect
              another.
            </Trans>
          </p>
        ) : null}
        {problem ? (
          <p className="ui-field__error" role="alert">
            {problem}
          </p>
        ) : null}
      </Dialog>
    );
  }

  const label = assetLabel(asset);
  return (
    <Dialog
      title={t`Connect a LineKeeper On device`}
      onClose={onClose}
      closeLabel={t`Close`}
      busy={scanning}
      data-testid="connect-device-made"
      actions={
        <>
          {found ? (
            <a
              className="ui-btn ui-btn--primary"
              href={deviceOpenUrl(found, made.connect, label)}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="connect-device-open"
            >
              {t`Open the device page`}
            </a>
          ) : canScan() ? (
            <Button
              variant="primary"
              disabled={scanning}
              onClick={() => void scan()}
              data-testid="connect-device-scan"
            >
              {scanning ? <Trans>Scanning…</Trans> : <Trans>Scan the device QR</Trans>}
            </Button>
          ) : null}
          {found && canScan() ? (
            <Button disabled={scanning} onClick={() => void scan()}>
              <Trans>Scan again</Trans>
            </Button>
          ) : null}
          <Button onClick={onClose} data-testid="connect-device-done">
            <Trans>Done</Trans>
          </Button>
        </>
      }
    >
      <p data-testid="connect-device-link-made">
        <Trans>
          The link for {label} is made. Its key is shown only now: connect the device before you
          close this window, or revoke the link under LineKeeper devices and make a new one.
        </Trans>
      </p>
      {canScan() ? (
        found ? (
          <p data-testid="connect-device-found">
            <Trans>
              Found a device at <strong className="ui-mono">{found.host}</strong>. Open its page in
              the phone's browser and press Connect there.
            </Trans>
          </p>
        ) : (
          <p className="ui-muted settings__note">
            <Trans>
              On the device open Settings, LineKeeper Up, Connect with the LK Up app, and scan the
              QR it shows.
            </Trans>
          </p>
        )
      ) : (
        <p className="ui-muted settings__note" data-testid="connect-device-no-scanner">
          <Trans>
            Scanning is in the phone app. Here, copy the link and paste it on the device: Settings,
            LineKeeper Up, Paste the link.
          </Trans>
        </p>
      )}
      <p>
        <Button
          size="sm"
          onClick={() => {
            void copyText(made.connect).then(setCopied);
          }}
          data-testid="connect-device-copy"
        >
          {copied ? <Trans>Copied</Trans> : <Trans>Copy the link</Trans>}
        </Button>
      </p>
      {problem ? (
        <p className="ui-field__error" role="alert" data-testid="connect-device-problem">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}
