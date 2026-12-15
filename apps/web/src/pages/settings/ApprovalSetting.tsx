// Settings → Organization → Approvals (contracts §78.1): `org.settings.approval_over`, the expected
// cost above which a work order waits for a manager's approval before it starts, in the
// organization's currency, to the cent; empty = approvals off (the key is removed). The
// administrator changes it; a manager sees it. The other keys of `settings` ride along unchanged.

import { Trans, useLingui } from "@lingui/react/macro";
import { approvalOverOf } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Input } from "@lkup/ui";
import { type FormEvent, useId, useState } from "react";
import { useSync } from "../../sync/context.tsx";
import { fieldString } from "../../sync/replica.ts";
import { SyncStateBadge } from "./shared.tsx";

/** The largest threshold the setting takes (the schema's cap). */
export const APPROVAL_OVER_MAX = 1_000_000_000;

/**
 * The typed threshold: `""` = off (null), else an amount ≥ 0 with at most two decimals (a dot or
 * a comma); `undefined` when it is neither.
 */
export function parseApprovalOver(text: string): number | null | undefined {
  const s = text.trim().replace(",", ".");
  if (s === "") return null;
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return undefined;
  const value = Number(s);
  return Number.isFinite(value) && value <= APPROVAL_OVER_MAX ? value : undefined;
}

/** `settings` with the threshold set, or without it for null; null when nothing is left. */
export function withApprovalOver(
  settings: Record<string, unknown>,
  value: number | null,
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.approval_over;
  if (value !== null) next.approval_over = value;
  return Object.keys(next).length > 0 ? next : null;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

export function ApprovalSetting({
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
  const current = approvalOverOf(org.fields.settings);
  const currentText = current === null ? "" : String(current);
  const currency = fieldString(org, "currency") ?? "USD";
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = typed ?? currentText;
  const changed = shown.trim() !== currentText;

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const value = parseApprovalOver(shown);
    if (value === undefined) {
      setError(t`Enter an amount with at most two decimals, or leave it empty.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withApprovalOver(rawSettings(org), value) },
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
      aria-label={t`Approvals`}
      data-testid="approval-setting"
    >
      <Field
        label={t`Approve work orders over`}
        htmlFor={id}
        hint={t`A work order whose expected cost is above this waits for a manager's approval before it starts. Empty: no approvals.`}
        error={error ?? undefined}
      >
        <span className="settings__file-limit-row">
          <Input
            id={id}
            className="ui-mono"
            value={shown}
            inputMode="decimal"
            maxLength={13}
            size={12}
            disabled={disabled || busy}
            invalid={error !== null}
            onChange={(e) => {
              setTyped(e.target.value);
              setError(null);
            }}
            data-testid="approval-over-input"
          />{" "}
          <span className="ui-mono">{currency}</span>
        </span>
      </Field>
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="approval-over-save"
          >
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </form>
  );
}
