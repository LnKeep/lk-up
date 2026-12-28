// `/settings/server` (plan 5.3, 5.5): what the macOS app's menu shows, for any browser — version,
// instance, CA fingerprint, addresses, the journal readout, the data directory; backups (the
// nightly snapshot, the copies into a folder and the recovery keys of contracts §31 in
// `ServerBackups.tsx`, the snapshot list, Backup now, Restore with a confirm); the update
// placeholder; the trust page.

import { Trans, useLingui } from "@lingui/react/macro";
import { Board, Button, Cell, Dialog, PageHeader } from "@lkup/ui";
import { useCallback, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { ConnectQr } from "../../components/ConnectQr.tsx";
import { type ServerInfo, type SnapshotInfo, useAdminApi } from "../../lib/admin.ts";
import { fetchHealth, type Health } from "../../lib/health.ts";
import { apiUrl } from "../../lib/server.ts";
import { CLIENT_VERSION } from "../../lib/version.ts";
import { useSync } from "../../sync/context.tsx";
import { ServerAddresses } from "./ServerAddresses.tsx";
import { BackupCopies, NightlySnapshot, RecoveryKeys } from "./ServerBackups.tsx";
import { RecoveryReport } from "./ServerRecovery.tsx";
import {
  AdminGate,
  AdminTable,
  formatBytes,
  formatDateTime,
  useAdminErrorText,
} from "./shared.tsx";

const HEALTH_POLL_MS = 5_000;
// Where new versions are published: the site's download section. The source repository is private, so its
// releases page answers 404 to a plant.
const DOWNLOAD_URL = "https://lnkeep.tech/up#download";

export function ServerPage() {
  return (
    <AdminGate>
      <ServerScreen />
    </AdminGate>
  );
}

/** "exported up to #N, T s ago" from the health fields (plan 5.2 layer 1). */
/**
 * The address the plant QR carries (contracts §32): the one chosen for links in Settings →
 * Organization, else the automatic choice (a private LAN address, never a VPN or virtual one),
 * else the first address. Written with a trailing slash like the server's address list.
 */
export function plantQrUrl(info: ServerInfo | null | undefined): string | null {
  if (!info) return null;
  const chosen = info.link_url ?? info.link_url_automatic ?? info.addresses[0] ?? null;
  if (!chosen) return null;
  return chosen.endsWith("/") ? chosen : `${chosen}/`;
}

export function journalReadout(
  health: Pick<Health, "journal_exported_seq" | "journal_exported_at" | "seq_high">,
  now: number,
): { seq: number; ageS: number | null; lag: number } {
  const seq = health.journal_exported_seq ?? 0;
  const at = health.journal_exported_at ?? null;
  return {
    seq,
    ageS: at === null ? null : Math.max(0, Math.round((now - at) / 1000)),
    lag: Math.max(0, (health.seq_high ?? 0) - seq),
  };
}

function ServerScreen() {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const sync = useSync();
  const [info, setInfo] = useState<ServerInfo | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState<SnapshotInfo | null>(null);
  const [withJournal, setWithJournal] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const journalId = useId();

  const load = useCallback(async () => {
    setError(null);
    try {
      const [i, s] = await Promise.all([api.serverInfo(), api.listSnapshots()]);
      setInfo(i);
      setSnapshots(s.snapshots);
    } catch (e) {
      setError(describe(e));
    }
  }, [api, describe]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    const poll = (): void => {
      fetchHealth()
        .then((h) => {
          if (!cancelled) {
            setHealth(h);
            setNow(Date.now());
          }
        })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, HEALTH_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function backup(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const snap = await api.createSnapshot();
      setNotice(t`Snapshot written: ${snap.file}`);
      await load();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function restore(): Promise<void> {
    if (!restoring) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.restore(restoring.name, withJournal);
      setNotice(
        t`Restored from ${restoring.name}: new epoch, ${res.replayed} journal entries replayed. Devices re-sync on their next contact.`,
      );
      setRestoring(null);
      await load();
      sync.syncNow().catch(() => undefined);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  const journal = health ? journalReadout(health, now) : null;
  const version = info?.version ?? health?.version ?? "—";
  const primary = plantQrUrl(info);

  return (
    <>
      <PageHeader
        title={t`Server`}
        description={t`Where this plant's data lives: identity, addresses, journal, backups.`}
        actions={
          <Button onClick={() => void load()} disabled={busy}>
            <Trans>Refresh</Trans>
          </Button>
        }
      />
      {error ? (
        <p className="ui-field__error settings__note" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="settings__note server__notice" role="status">
          {notice}
        </p>
      ) : null}

      <Board className="server__board" columns="repeat(auto-fit, minmax(180px, 1fr))">
        <Cell
          label={t`Version`}
          value={<span className="ui-mono">{version}</span>}
          note={t`This app: ${CLIENT_VERSION}`}
        />
        <Cell
          label={t`Instance`}
          value={
            <span className="ui-mono server__id">
              {info?.instance_id ?? health?.instance_id ?? "—"}
            </span>
          }
          note={info ? t`Epoch ${info.epoch.slice(-6)} · ${info.mode}` : null}
        />
        <Cell
          label={t`Journal`}
          value={
            journal ? (
              journal.ageS === null ? (
                <Trans>not exported yet</Trans>
              ) : (
                <span className="ui-mono">
                  <Trans>
                    #{journal.seq}, {journal.ageS} s ago
                  </Trans>
                </span>
              )
            ) : (
              "—"
            )
          }
          note={
            journal
              ? t`${journal.lag} operations waiting; ${health?.seq_high ?? 0} accepted in all`
              : null
          }
          data-testid="journal-cell"
        />
        <Cell
          label={t`Clients`}
          value={
            <span className="ui-mono">
              ≥ {info?.min_client_version ?? health?.min_client_version ?? "—"}
            </span>
          }
          note={
            info
              ? t`Offline limit ${Math.round(info.offline_limit_s / 3600)} h · retention ${info.retention_days} days`
              : null
          }
        />
        <Cell
          label={t`Telegram`}
          value={
            info?.telegram === undefined
              ? "—"
              : info.telegram === "off"
                ? t`Off`
                : info.telegram === "ok"
                  ? t`Working`
                  : t`Not working`
          }
          note={
            info?.telegram?.startsWith("error: ") ? (
              <span className="ui-mono">{info.telegram.slice("error: ".length)}</span>
            ) : (
              <Link to="/settings/notifications">{t`Notifications settings`}</Link>
            )
          }
          data-testid="telegram-cell"
        />
        <Cell
          label={t`Email`}
          value={
            info?.email === undefined
              ? "—"
              : info.email === "off"
                ? t`Off`
                : info.email === "ok"
                  ? t`Working`
                  : t`Not working`
          }
          note={
            info?.email?.startsWith("error: ") ? (
              <span className="ui-mono">{info.email.slice("error: ".length)}</span>
            ) : (
              <Link to="/settings/notifications">{t`Notifications settings`}</Link>
            )
          }
          data-testid="email-cell"
        />
      </Board>

      {info?.recovery ? <RecoveryReport recovery={info.recovery} /> : null}

      <section className="settings__section" aria-labelledby="addresses-title">
        <h2 id="addresses-title" className="settings__title">
          <Trans>Addresses and trust</Trans>
        </h2>
        <p className="settings__note">
          <Trans>
            Phones and browsers reach the server on any of these; the certificate covers them all.
            The fingerprint is what phones pin and what the plant QR carries.
          </Trans>
        </p>
        <dl className="server__facts">
          <dt>
            <Trans>Addresses</Trans>
          </dt>
          {(info?.addresses ?? []).map((a) => (
            <dd key={a}>
              <a className="ui-mono" href={a}>
                {a}
              </a>
            </dd>
          ))}
          {info === null ? <dd className="ui-muted">—</dd> : null}
          <dt>
            <Trans>CA fingerprint</Trans>
          </dt>
          <dd className="ui-mono server__fp" data-testid="server-fingerprint">
            {info?.fingerprint ?? health?.fingerprint ?? "—"}
          </dd>
          <dt>
            <Trans>Data directory</Trans>
          </dt>
          <dd className="ui-mono">{info?.data_dir ?? "—"}</dd>
        </dl>
        <div className="settings__form-actions">
          <Link to="/trust" className="ui-btn ui-btn--secondary">
            {t`Trust this server`}
          </Link>
          <a className="ui-btn ui-btn--secondary" href="/api/trust/ca.crt" download="lkup-ca.crt">
            {t`Download CA certificate`}
          </a>
          <a
            className="ui-btn ui-btn--secondary"
            href={apiUrl("/health")}
            target="_blank"
            rel="noreferrer"
          >
            {t`Health page (no sign-in)`}
          </a>
        </div>
        <p className="settings__note">
          <Trans>
            The health page shows version, addresses, journal and the last snapshot to anyone who
            opens it — for the plant's IT and monitoring; it holds no plant data.
          </Trans>
        </p>
        {info?.extra_sans !== undefined ? (
          <ServerAddresses info={info} onChanged={setInfo} reload={load} />
        ) : null}
        {info && primary ? (
          <details className="fold server__qr">
            <summary>{t`Plant QR`}</summary>
            <ConnectQr url={primary} fingerprint={info.fingerprint} instanceId={info.instance_id} />
          </details>
        ) : null}
      </section>

      <section className="settings__section" aria-labelledby="backups-title">
        <div className="settings__section-head">
          <h2 id="backups-title" className="settings__title">
            <Trans>Backups</Trans>
          </h2>
          <Button variant="primary" onClick={() => void backup()} disabled={busy}>
            <Trans>Backup now</Trans>
          </Button>
        </div>
        <p className="settings__note">
          <Trans>
            A snapshot is a complete copy of the database in{" "}
            <span className="ui-mono">{info?.snapshot_dir ?? "backups/snapshots"}</span>. The server
            takes one every night at 02:00 (site time) and keeps the newest 14 of those; the journal
            export next to it runs continuously.
          </Trans>
        </p>
        {info?.backups ? <NightlySnapshot backups={info.backups} /> : null}
        <AdminTable
          caption={t`Snapshots`}
          empty={
            snapshots === null && !error ? t`Loading…` : t`No snapshots yet. Press Backup now.`
          }
          rows={snapshots ?? []}
          rowKey={(s) => s.name}
          columns={[
            { key: "name", header: t`File`, mono: true, render: (s) => s.name },
            {
              key: "created",
              header: t`Created`,
              mono: true,
              render: (s) => formatDateTime(s.created_at, i18n.locale),
            },
            {
              key: "size",
              header: t`Size`,
              mono: true,
              align: "end",
              render: (s) => formatBytes(s.size, i18n.locale),
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              align: "end",
              render: (s) => (
                <Button size="sm" variant="danger" disabled={busy} onClick={() => setRestoring(s)}>
                  <Trans>Restore…</Trans>
                </Button>
              ),
            },
          ]}
        />
        {info?.backups ? (
          <>
            <BackupCopies info={info} backups={info.backups} onChanged={load} />
            <RecoveryKeys
              info={info}
              backups={info.backups}
              onSaved={async (message) => {
                setNotice(message);
                await load();
              }}
            />
          </>
        ) : null}
      </section>

      <section className="settings__section" aria-labelledby="updates-title">
        <h2 id="updates-title" className="settings__title">
          <Trans>Updates</Trans>
        </h2>
        <p className="settings__note">
          <Trans>
            Server {version}. Signed automatic updates are not available yet: new versions are
            published as downloads; install one over the current server and its data stays in place.
          </Trans>
        </p>
        <div className="settings__form-actions">
          <a
            className="ui-btn ui-btn--secondary"
            href={DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer"
          >
            {t`Check for updates`}
          </a>
        </div>
      </section>

      {restoring ? (
        <Dialog
          title={t`Restore ${restoring.name}?`}
          closeLabel={t`Cancel`}
          onClose={() => setRestoring(null)}
          busy={busy}
          data-testid="restore-dialog"
          actions={
            <>
              <Button variant="danger" onClick={() => void restore()} disabled={busy}>
                <Trans>Restore</Trans>
              </Button>
              <Button onClick={() => setRestoring(null)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Trans>
              The current database is moved aside and replaced by the snapshot from{" "}
              {formatDateTime(restoring.created_at, i18n.locale)}. Every device re-syncs afterwards
              and brings back what it still holds.
            </Trans>
          </p>
          <label className="settings__check" htmlFor={journalId}>
            <input
              id={journalId}
              type="checkbox"
              checked={withJournal}
              onChange={(e) => setWithJournal(e.target.checked)}
            />
            <Trans>Replay the exported journal after the snapshot (recommended)</Trans>
          </label>
        </Dialog>
      ) : null}
    </>
  );
}
