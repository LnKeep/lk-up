// Settings → Organization → Logo (contracts §66.1, decision 11 of part XI): one PNG or JPEG of at
// most 1 MB per organization, printed on the work order PDF and the `/report` poster. The
// administrator picks a file; its bytes are queued beside the `org` update that names its hash in
// `settings.logo_sha` (one write, like a photo answer: "operations first, then blobs"), so it works
// offline and uploads with the next sync. Remove drops the key. Managers see the logo; anyone
// signed in may read the blob (the server's `blobAccess`). The other keys of `settings` ride along.

import { Trans, useLingui } from "@lingui/react/macro";
import { logoShaOf } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { useId, useState } from "react";
import { useBlobSrc } from "../../lib/blobs.ts";
import { sha256Hex } from "../../lib/probe.ts";
import { useSync } from "../../sync/context.tsx";

/** Contracts §66.1: a logo is at most 1 MB. */
export const LOGO_MAX_BYTES = 1024 * 1024;
export const LOGO_TYPES: readonly string[] = ["image/png", "image/jpeg"];

/** Why a file cannot be the logo: its type, its size, or nothing. */
export function logoProblem(file: { type: string; size: number }): "type" | "size" | null {
  if (!LOGO_TYPES.includes(file.type.toLowerCase())) return "type";
  if (file.size > LOGO_MAX_BYTES) return "size";
  return null;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function LogoSetting({ org, disabled }: { org: EditableState; disabled: boolean }) {
  const { t } = useLingui();
  const sync = useSync();
  const id = useId();
  const sha = logoShaOf(org.fields.settings);
  const src = useBlobSrc(sha);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function write(
    next: string | null,
    blob?: { sha: string; mime: string; bytes: Uint8Array },
  ) {
    const settings = rawSettings(org);
    delete settings.logo_sha;
    if (next !== null) settings.logo_sha = next;
    setBusy(true);
    setError(null);
    try {
      await sync.write(
        {
          entity: "org",
          entity_id: org.entity_id,
          kind: "update",
          payload: { settings: Object.keys(settings).length > 0 ? settings : null },
        },
        blob ? { blob } : undefined,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function pick(file: File | undefined): Promise<void> {
    if (!file) return;
    const problem = logoProblem(file);
    if (problem === "type") return setError(t`Choose a PNG or JPEG image.`);
    if (problem === "size")
      return setError(t`The logo is larger than 1 MB. Choose a smaller file.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256Hex(bytes);
    await write(hash, { sha: hash, mime: file.type.toLowerCase(), bytes });
  }

  return (
    <div className="settings__form settings__logo" data-testid="org-logo">
      <h3 className="settings__subtitle">
        <Trans>Logo</Trans>
      </h3>
      <p className="ui-muted settings__note">
        <Trans>Printed on the work order PDF and the problem report poster.</Trans>
      </p>
      {sha ? (
        src ? (
          <img
            className="settings__logo-preview"
            src={src}
            alt={t`Logo`}
            data-testid="org-logo-img"
          />
        ) : (
          <p className="ui-muted">
            <Trans>The logo will appear when the device is online.</Trans>
          </p>
        )
      ) : (
        <p className="ui-muted" data-testid="org-logo-none">
          <Trans>No logo yet.</Trans>
        </p>
      )}
      {disabled ? null : (
        <div className="settings__form-actions">
          <Field
            label={sha ? t`Replace the logo` : t`Choose a logo`}
            htmlFor={id}
            hint={t`PNG or JPEG, at most 1 MB.`}
          >
            <Input
              id={id}
              type="file"
              accept="image/png,image/jpeg"
              disabled={busy}
              onChange={(e) => {
                void pick(e.target.files?.[0]);
                e.target.value = "";
              }}
              data-testid="org-logo-file"
            />
          </Field>
          {sha ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => void write(null)}
              data-testid="org-logo-remove"
            >
              <Trans>Remove</Trans>
            </Button>
          ) : null}
        </div>
      )}
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
