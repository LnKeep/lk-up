// `/settings/lk-devices` (contracts §146.1, STATUS → Next H.2): the LineKeeper On devices connected
// to machines — one row for each link an administrator made: its name, the machine, the device (its
// name and software once it has said hello), when it was last heard from and where the link stands
// (waiting for its device, connected, revoked). **Revoke** is immediate: the device's next call is
// refused and it has to be connected again. A link is made on the machine's own page (**Connect
// device…**, `ConnectDevice.tsx`). The links live on the server only: the page asks it while online
// and says «Devices need the server.» otherwise; nothing of it is in the replica. With no device
// listed, a paragraph says what a device gives and links the site page (contracts §192.2).

import "./lk-devices.css";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, PageHeader, StatusBadge } from "@lkup/ui";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { type LkDeviceInfo, useAdminApi } from "../../lib/admin.ts";
import { useOnline } from "../../lib/doc-open.ts";
import { type LkDeviceState, lkDeviceState } from "../../lib/lk-devices.ts";
import { LK_ON_URL } from "../../lib/lk-on-hint.ts";
import { AdminGate, AdminTable, formatDateTime, useAdminErrorText } from "./shared.tsx";

export function LkDevicesPage() {
  return (
    <AdminGate>
      <LkDevicesScreen />
    </AdminGate>
  );
}

function LkDevicesScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const online = useOnline();
  const describe = useAdminErrorText();
  const [devices, setDevices] = useState<LkDeviceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<LkDeviceInfo | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setDevices(await api.listLkDevices());
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    if (online) void load();
  }, [online, load]);

  async function revoke(device: LkDeviceInfo): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.revokeLkDevice(device.id);
      setRevoking(null);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const stateLabels: Record<LkDeviceState, [string, "run" | "warn" | "stop" | "neutral"]> = {
    waiting: [t`Waiting for the device`, "warn"],
    connected: [t`Connected`, "run"],
    revoked: [t`Revoked`, "stop"],
  };

  return (
    <>
      <PageHeader
        title={t`LineKeeper devices`}
        description={t`LineKeeper On devices that send a machine's stops to this server. Connect one from the machine's own page.`}
      />
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {!online ? (
        <p className="ui-muted settings__note" role="status" data-testid="lk-devices-offline">
          <Trans>Devices need the server.</Trans>
        </p>
      ) : (
        <section data-testid="lk-devices" aria-label={t`LineKeeper devices`}>
          <AdminTable
            caption={t`LineKeeper devices`}
            empty={
              devices === null && !error ? (
                t`Loading…`
              ) : (
                <span data-testid="lk-devices-empty">
                  <Trans>
                    No devices yet. Open a machine and choose Connect device… to connect one.
                  </Trans>
                </span>
              )
            }
            rows={devices ?? []}
            rowKey={(r) => r.id}
            columns={[
              {
                key: "name",
                header: t`Name`,
                render: (r) => (
                  <span data-testid="lk-device-row" data-state={lkDeviceState(r)} data-id={r.id}>
                    <strong>{r.name}</strong>
                    <span className="ui-mono lk-devices__sub ui-muted">{`lkdev_${r.hint}…`}</span>
                  </span>
                ),
              },
              {
                key: "asset",
                header: t`Machine`,
                render: (r) => (
                  <Link to={`/assets/${r.asset_id}`}>
                    {[r.asset_code, r.asset_name].filter(Boolean).join(" ") || r.asset_id}
                  </Link>
                ),
              },
              {
                key: "device",
                header: t`Device`,
                render: (r) =>
                  r.device_name === null ? (
                    t`Not connected yet`
                  ) : (
                    <>
                      {r.device_name}
                      {r.software ? (
                        <span className="ui-mono lk-devices__sub ui-muted">{r.software}</span>
                      ) : null}
                    </>
                  ),
              },
              {
                key: "contact",
                header: t`Last contact`,
                render: (r) =>
                  r.last_seen_at === null
                    ? t`No contact yet`
                    : formatDateTime(r.last_seen_at, i18n.locale),
              },
              {
                key: "state",
                header: t`State`,
                phone: "meta",
                render: (r) => {
                  const [label, tone] = stateLabels[lkDeviceState(r)];
                  return <StatusBadge tone={tone}>{label}</StatusBadge>;
                },
              },
              {
                key: "actions",
                header: t`Actions`,
                actions: true,
                align: "end",
                render: (r) =>
                  r.revoked_at === null ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => setRevoking(r)}
                      data-testid="lk-device-revoke"
                    >
                      <Trans>Revoke</Trans>
                    </Button>
                  ) : null,
              },
            ]}
          />
          {devices !== null && devices.length === 0 && !error ? (
            <p className="ui-muted settings__note" data-testid="lk-devices-about">
              <Trans>
                A LineKeeper On device on a machine sends its stops here by itself, with the alarm
                as the cause; its run hours for planned maintenance; and a request when someone
                presses Call maintenance on its panel.
              </Trans>{" "}
              <a
                href={LK_ON_URL}
                target="_blank"
                rel="noreferrer"
                data-testid="lk-devices-about-link"
              >
                <Trans>What LineKeeper On is</Trans>
              </a>
            </p>
          ) : null}
        </section>
      )}
      {revoking ? (
        <Dialog
          title={t`Revoke “${revoking.name}”?`}
          closeLabel={t`Cancel`}
          onClose={() => setRevoking(null)}
          busy={busy}
          data-testid="lk-device-revoke-dialog"
          actions={
            <>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void revoke(revoking)}
                data-testid="lk-device-revoke-confirm"
              >
                <Trans>Revoke</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setRevoking(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The device's next call is refused and it stops sending. To use it again, connect it
              from the machine's page.
            </Trans>
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
