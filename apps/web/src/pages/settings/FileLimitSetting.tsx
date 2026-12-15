// Settings → Organization → Largest file (contracts §74.1): the biggest file anyone may upload,
// `org.settings.max_file_mb`, a whole number of MB from 1 to 200 (absent = 25). The administrator
// changes it; a manager sees it. The other keys of `settings` ride along unchanged. Lowering it
// never touches files already stored; the server refuses bigger uploads with the number.

import { Trans, useLingui } from "@lingui/react/macro";
import { MAX_FILE_MB_CAP, MAX_FILE_MB_DEFAULT, MAX_FILE_MB_MIN, maxFileMb } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { useSync } from "../../sync/context.tsx";
import { SyncStateBadge } from "./shared.tsx";

/** The typed limit as a whole number of MB in range, or null. */
export function parseFileLimit(text: string): number | null {
  const s = text.trim();
  if (!/^\d{1,4}$/.test(s)) return null;
  const mb = Number(s);
  return mb >= MAX_FILE_MB_MIN && mb <= MAX_FILE_MB_CAP ? mb : null;
}

/** `settings` with the limit set; the default removes the key (absent = 25 MB). */
export function withFileLimit(
  settings: Record<string, unknown>,
  mb: number,
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.max_file_mb;
  if (mb !== MAX_FILE_MB_DEFAULT) next.max_file_mb = mb;
  return Object.keys(next).length > 0 ? next : null;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function FileLimitSetting({
  org,
  pending,
  disabled,
}: {
  org: EditableState;
  pending: boolean;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const current = maxFileMb(org.fields.settings);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = typed ?? String(current);
  const changed = shown.trim() !== String(current);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const mb = parseFileLimit(shown);
    if (mb === null) {
      setError(t`Enter a whole number of MB from ${MAX_FILE_MB_MIN} to ${MAX_FILE_MB_CAP}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withFileLimit(rawSettings(org), mb) },
      });
      setTyped(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form settings__file-limit"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={t`Largest file`}
      data-testid="file-limit-setting"
    >
      <Field
        label={t`Largest file`}
        htmlFor={id}
        hint={t`Photos are reduced on the phone before upload; this limits documents and other files.`}
        error={error ?? undefined}
      >
        <span className="settings__file-limit-row">
          <Input
            id={id}
            className="ui-mono"
            value={shown}
            inputMode="numeric"
            maxLength={4}
            size={5}
            disabled={disabled || busy}
            invalid={error !== null}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
            data-testid="file-limit-input"
          />{" "}
          <span>
            <Trans>MB</Trans>
          </span>
        </span>
      </Field>
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="file-limit-save"
          >
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </form>
  );
}
