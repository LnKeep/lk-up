// Settings → Organization → Purchasing (contracts §103.4, §103.8): per site, the amount above
// which a purchase order waits for a manager's approval (empty = no approvals at that site) and
// whether the server drafts purchase orders for the parts at or below their minimum (off unless
// ticked). `org.settings.purchasing`, site id → `{ approval_over?, auto_po? }`; a site with
// neither loses its key; the other keys of `settings` ride along unchanged. Administrators change
// it; managers see it. Behind the Parts module.

import { Trans, useLingui } from "@lingui/react/macro";
import { autoPoOn, poApprovalOverOf } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Input } from "@lkup/ui";
import { type FormEvent, useState } from "react";
import { useSync } from "../../sync/context.tsx";
import { fieldString } from "../../sync/replica.ts";
import { parseApprovalOver } from "./ApprovalSetting.tsx";
import { SyncStateBadge } from "./shared.tsx";
import "../../components/vendor-offers.css";

interface SiteForm {
  over: string;
  auto: boolean;
}

function rawSettings(org: EditableState): Record<string, unknown> {
  const raw = org.fields.settings;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
}

/**
 * `settings` with the purchasing map of `values` (site → threshold or null, auto on or off): a
 * site with neither is left out, an empty map removes the key; null when nothing is left.
 */
export function withPurchasing(
  settings: Record<string, unknown>,
  values: ReadonlyMap<string, { over: number | null; auto: boolean }>,
): Record<string, unknown> | null {
  const next = { ...settings };
  delete next.purchasing;
  const map: Record<string, { approval_over?: number; auto_po?: boolean }> = {};
  for (const [site, v] of values) {
    const one: { approval_over?: number; auto_po?: boolean } = {};
    if (v.over !== null) one.approval_over = v.over;
    if (v.auto) one.auto_po = true;
    if (Object.keys(one).length > 0) map[site] = one;
  }
  if (Object.keys(map).length > 0) next.purchasing = map;
  return Object.keys(next).length > 0 ? next : null;
}

export function PurchasingSetting({
  org,
  sites,
  pending,
  disabled,
}: {
  org: EditableState;
  sites: readonly EditableState[];
  pending: boolean;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const sync = useSync();
  const current = (siteId: string): SiteForm => {
    const over = poApprovalOverOf(org.fields.settings, siteId);
    return { over: over === null ? "" : String(over), auto: autoPoOn(org.fields.settings, siteId) };
  };
  const [typed, setTyped] = useState<Record<string, SiteForm>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = (siteId: string) => typed[siteId] ?? current(siteId);
  const changed = sites.some((s) => {
    const a = shown(s.entity_id);
    const b = current(s.entity_id);
    return a.over.trim() !== b.over || a.auto !== b.auto;
  });
  const currency = fieldString(org, "currency") ?? "USD";

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const values = new Map<string, { over: number | null; auto: boolean }>();
    for (const s of sites) {
      const form = shown(s.entity_id);
      const over = parseApprovalOver(form.over);
      if (over === undefined) {
        setError(t`Enter an amount with at most two decimals, or leave it empty.`);
        return;
      }
      values.set(s.entity_id, { over, auto: form.auto });
    }
    // Sites this person does not see keep what they had.
    const raw = rawSettings(org).purchasing;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [site, v] of Object.entries(raw as Record<string, unknown>)) {
        if (values.has(site) || !v || typeof v !== "object") continue;
        const one = v as { approval_over?: unknown; auto_po?: unknown };
        values.set(site, {
          over: typeof one.approval_over === "number" ? one.approval_over : null,
          auto: one.auto_po === true,
        });
      }
    }
    setBusy(true);
    setError(null);
    try {
      await sync.write({
        entity: "org",
        entity_id: org.entity_id,
        kind: "update",
        payload: { settings: withPurchasing(rawSettings(org), values) },
      });
      setTyped({});
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="settings__form"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      aria-label={t`Purchasing`}
      data-testid="purchasing-setting"
    >
      <h3 className="settings__subtitle">
        <Trans>Purchasing</Trans>
      </h3>
      <p className="ui-muted settings__note">
        <Trans>
          Per site: purchase orders over the amount wait for a manager's approval (empty: no
          approvals), and the server can draft purchase orders for the parts at or below their
          minimum, one per vendor each day.
        </Trans>
      </p>
      <ul className="offers">
        {sites.map((s) => {
          const form = shown(s.entity_id);
          const set = (patch: Partial<SiteForm>) => {
            setTyped({ ...typed, [s.entity_id]: { ...form, ...patch } });
            setError(null);
          };
          const name = fieldString(s, "name") ?? "";
          return (
            <li
              key={s.entity_id}
              className="offers__item"
              data-testid="purchasing-site"
              data-site={s.entity_id}
            >
              <span className="offers__head">{name}</span>
              <span className="settings__file-limit-row">
                <span>{t`Approve purchase orders over`}</span>{" "}
                <Input
                  className="ui-mono"
                  value={form.over}
                  inputMode="decimal"
                  maxLength={13}
                  size={12}
                  disabled={disabled || busy}
                  aria-label={t`Approve purchase orders over (${name})`}
                  onChange={(e) => set({ over: e.target.value })}
                  data-testid="purchasing-over"
                />{" "}
                <span className="ui-mono">{currency}</span>
              </span>
              <label>
                <input
                  type="checkbox"
                  checked={form.auto}
                  disabled={disabled || busy}
                  onChange={(e) => set({ auto: e.target.checked })}
                  data-testid="purchasing-auto"
                />{" "}
                <Trans>Draft purchase orders below minimum</Trans>
              </label>
            </li>
          );
        })}
      </ul>
      {error ? (
        <p className="ui-field__error" role="alert">
          {error}
        </p>
      ) : null}
      {disabled ? null : (
        <div className="settings__form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !changed}
            data-testid="purchasing-save"
          >
            <Trans>Save</Trans>
          </Button>
          <SyncStateBadge pending={pending} />
        </div>
      )}
    </form>
  );
}
