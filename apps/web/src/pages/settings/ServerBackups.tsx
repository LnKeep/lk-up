// Settings → Server, the backups the server makes by itself (contracts §31, plan 5.3): the nightly
// snapshot (last, next, the last failure), the copies into a folder on another disk or a NAS
// (Windows and Linux; on a Mac the app makes them), and the recovery keys file — with the amber
// line until it has been saved once.

import { Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { type BackupsInfo, type ServerInfo, useAdminApi } from "../../lib/admin.ts";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import { isSyncError } from "../../sync/transport.ts";
import { formatDateTime, useAdminErrorText } from "./shared.tsx";

/** Contracts §31: the passphrase of the keys file. */
export const MIN_PASSPHRASE = 12;

// Example paths of the folder field (not translated).
const WIN_DRIVE = "E:\\LineKeeper backups";
const WIN_SHARE = "\\\\nas\\backups";
const UNIX_FOLDER = "/mnt/backup";

/** Last and next nightly snapshot, and why the last one failed. */
export function NightlySnapshot({ backups }: { backups: BackupsInfo }) {
  const { i18n } = useLingui();
  return (
    <dl className="server__facts server__nightly" data-testid="nightly-snapshot">
      <dt>
        <Trans>Last snapshot</Trans>
      </dt>
      <dd className="ui-mono">
        {backups.last_snapshot_at === null ? (
          <Trans>none yet</Trans>
        ) : (
          formatDateTime(backups.last_snapshot_at, i18n.locale)
        )}
      </dd>
      <dt>
        <Trans>Next nightly snapshot</Trans>
      </dt>
      <dd className="ui-mono">{formatDateTime(backups.next_snapshot_at, i18n.locale)}</dd>
      {backups.last_snapshot_error ? (
        <dd className="ui-field__error" role="alert">
          <Trans>The last nightly snapshot failed: {backups.last_snapshot_error}</Trans>
        </dd>
      ) : null}
    </dl>
  );
}

/** The folder of the `full` copies: shown, changed, removed; on a Mac, a pointer to the app. */
export function BackupCopies({
  info,
  backups,
  onChanged,
}: {
  info: ServerInfo;
  backups: BackupsInfo;
  onChanged: () => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const [editing, setEditing] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pathId = useId();
  const mac = info.platform === "darwin";

  function explain(e: unknown): string {
    if (!isSyncError(e, "path_not_writable")) return describe(e);
    const detail = typeof e.body?.detail === "string" ? e.body.detail : "";
    switch (e.body?.reason) {
      case "not_absolute":
        return t`Type the full path of the folder.`;
      case "not_found":
        return t`The server cannot find that folder. Is the disk connected?`;
      case "not_a_directory":
        return t`That is a file, not a folder.`;
      case "inside_data_dir":
        return t`Choose a folder outside the server's data directory, preferably on another disk.`;
      default:
        return detail
          ? t`The server cannot write to that folder (${detail}).`
          : t`The server cannot write to that folder.`;
    }
  }

  async function save(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.setBackupTarget(path.trim());
      setEditing(false);
      await onChanged();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.setBackupTarget(null);
      await onChanged();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="server__block" data-testid="backup-copies">
      <h3 className="settings__subtitle">
        <Trans>Backup copies</Trans>
      </h3>
      {mac ? (
        <p className="settings__note">
          <Trans>
            On a Mac the LineKeeper Up app keeps the copies: open it, then Settings → Backups, and
            choose a folder on another disk, a NAS or a synced folder.
          </Trans>
        </p>
      ) : (
        <p className="settings__note">
          <Trans>
            Every hour and after each nightly snapshot the server copies the snapshots, the journal,
            the attachments and the audit log into a folder on another disk, a NAS or a USB drive,
            so a broken disk does not take the backups with it.
          </Trans>
        </p>
      )}
      {!mac || backups.target !== null ? (
        <dl className="server__facts">
          <dt>
            <Trans>Folder</Trans>
          </dt>
          <dd className={backups.target ? "ui-mono" : "ui-muted"} data-testid="backup-target">
            {backups.target ?? t`Not set`}
          </dd>
          {backups.target !== null ? (
            <>
              <dt>
                <Trans>Last copy</Trans>
              </dt>
              <dd className="ui-mono">
                {backups.last_copy_at === null
                  ? t`not yet`
                  : formatDateTime(backups.last_copy_at, i18n.locale)}
              </dd>
              {backups.last_copy_error ? (
                <dd className="ui-field__error" role="alert" data-testid="backup-copy-error">
                  <Trans>The last copy failed: {backups.last_copy_error}</Trans>
                </dd>
              ) : null}
            </>
          ) : null}
        </dl>
      ) : null}
      {error && !editing ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="settings__form-actions">
        {mac ? null : (
          <Button
            onClick={() => {
              setPath(backups.target ?? "");
              setError(null);
              setEditing(true);
            }}
            disabled={busy}
          >
            {backups.target === null ? t`Choose a folder…` : t`Change…`}
          </Button>
        )}
        {backups.target !== null ? (
          <Button variant="danger" onClick={() => void remove()} disabled={busy}>
            <Trans>Remove</Trans>
          </Button>
        ) : null}
      </div>
      {editing ? (
        <Dialog
          title={t`Folder for backup copies`}
          closeLabel={t`Cancel`}
          onClose={() => setEditing(false)}
          busy={busy}
          data-testid="backup-target-dialog"
          actions={
            <>
              <Button variant="primary" type="submit" form="backup-target-form" disabled={busy}>
                <Trans>Save</Trans>
              </Button>
              <Button onClick={() => setEditing(false)} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form
            id="backup-target-form"
            className="settings__form server__dialog-form"
            onSubmit={save}
            noValidate
          >
            <Field
              label={t`Folder on the server`}
              htmlFor={pathId}
              hint={
                info.platform === "win32"
                  ? t`As the server sees it, for example ${WIN_DRIVE} or a network share such as ${WIN_SHARE}. The server runs as a Windows service: a drive letter mapped in your own account is not visible to it.`
                  : t`As the server sees it, for example ${UNIX_FOLDER}.`
              }
            >
              <Input
                id={pathId}
                className="ui-mono"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <p className="ui-muted">
              <Trans>The server checks that it can write there, then makes the first copy.</Trans>
            </p>
            {error ? (
              <p className="ui-field__error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        </Dialog>
      ) : null}
    </div>
  );
}

/** The recovery keys file: the amber line until it was saved, and the dialog that saves it. */
export function RecoveryKeys({
  info,
  backups,
  onSaved,
}: {
  info: ServerInfo;
  backups: BackupsInfo;
  onSaved: (message: string) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const api = useAdminApi();
  const describe = useAdminErrorText();
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = { passphrase: useId(), confirm: useId() };

  function close(): void {
    setOpen(false);
    setPassphrase("");
    setConfirm("");
    setError(null);
  }

  async function submit(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if ([...passphrase.normalize("NFKC")].length < MIN_PASSPHRASE) {
      setError(t`The passphrase needs at least ${MIN_PASSPHRASE} characters.`);
      return;
    }
    if (passphrase !== confirm) {
      setError(t`The two passphrases differ.`);
      return;
    }
    if (!canSaveFiles()) {
      setError(
        t`This device cannot save the file. Save the recovery keys from a browser on a computer.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const file = await api.saveRecoveryKeys(passphrase, info.instance_id);
      const outcome = await saveBlob(file.blob, file.filename);
      if (outcome === "cancelled" || outcome === "unsupported") {
        setError(t`The file was not saved. Try again.`);
        return;
      }
      close();
      await onSaved(t`Recovery keys saved as ${file.filename}. Store the file away from this PC.`);
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="server__block" data-testid="recovery-keys">
      <h3 className="settings__subtitle">
        <Trans>Recovery keys</Trans>
      </h3>
      {backups.keys_saved_at === null ? (
        <p className="server__warn" data-testid="keys-never-saved">
          <Trans>Recovery keys have never been saved</Trans>
        </p>
      ) : (
        <p className="settings__note" data-testid="keys-saved">
          <Trans>Recovery keys saved {formatDateTime(backups.keys_saved_at, i18n.locale)}.</Trans>
        </p>
      )}
      <p className="settings__note">
        <Trans>
          The server's identity and certificate in one file, locked with a passphrase. With it, a
          server restored onto another PC is the same server and phones keep trusting it; without
          it, every phone has to connect to it again. The backup copies do not contain it.
        </Trans>
      </p>
      <div className="settings__form-actions">
        <Button onClick={() => setOpen(true)}>
          <Trans>Save recovery keys…</Trans>
        </Button>
      </div>
      {open ? (
        <Dialog
          title={t`Save recovery keys`}
          closeLabel={t`Cancel`}
          onClose={close}
          busy={busy}
          data-testid="recovery-keys-dialog"
          actions={
            <>
              <Button variant="primary" type="submit" form="recovery-keys-form" disabled={busy}>
                <Trans>Save the file</Trans>
              </Button>
              <Button onClick={close} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <form
            id="recovery-keys-form"
            className="settings__form server__dialog-form"
            onSubmit={submit}
            noValidate
          >
            <p>
              <Trans>
                Store this file away from this PC: a USB stick in a drawer, a password manager, the
                plant's documents. Anyone with the file and its passphrase can pose as this server.
              </Trans>
            </p>
            <Field
              label={t`Passphrase`}
              htmlFor={ids.passphrase}
              hint={t`At least ${MIN_PASSPHRASE} characters. Without it the file cannot be opened, not even by LineKeeper Up.`}
            >
              <Input
                id={ids.passphrase}
                type="password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Field label={t`Repeat the passphrase`} htmlFor={ids.confirm}>
              <Input
                id={ids.confirm}
                type="password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            {error ? (
              <p className="ui-field__error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        </Dialog>
      ) : null}
    </div>
  );
}
