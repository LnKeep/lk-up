// Settings → Organization → Problem report poster (contracts §66.4): a manager picks one of their
// sites and, if they like, a location of it, and **Print poster…** fetches the server's one-page
// PDF «Report a problem» with the logo, the site (and location) and a large QR code to
// `/report?s=<site>&l=<location>`, the steps in English and Spanish. Downloaded on the desktop,
// handed to the share sheet in the phone app. Only while reports without sign-in are on.

import { Trans, useLingui } from "@lingui/react/macro";
import { reportsEnabled } from "@lkup/schema";
import type { EditableState } from "@lkup/sync";
import { Button, Field, Select } from "@lkup/ui";
import { useId, useMemo, useState } from "react";
import { canSaveFiles, saveBlob } from "../../lib/download.ts";
import { fetchServerFile, posterPath } from "../../lib/wo-pdf.ts";
import { fieldString, useActor, useLive } from "../../sync/replica.ts";
import { isSyncError } from "../../sync/transport.ts";

/** "Plant / Hall A": a location and its parents among `byId`. */
function pathOf(byId: ReadonlyMap<string, EditableState>, id: string): string {
  const names: string[] = [];
  const seen = new Set<string>();
  let cursor = byId.get(id);
  while (cursor && !seen.has(cursor.entity_id)) {
    seen.add(cursor.entity_id);
    names.unshift(fieldString(cursor, "name") ?? "");
    const parent = fieldString(cursor, "parent_id");
    cursor = parent ? byId.get(parent) : undefined;
  }
  return names.join(" / ");
}

export function PosterSetting({ org }: { org: EditableState }) {
  const { t } = useLingui();
  const ids = { site: useId(), location: useId() };
  const actor = useActor();
  const allSites = useLive("site");
  const allLocations = useLive("location");
  const sites = useMemo(
    () =>
      allSites
        .filter((s) => actor?.site_ids.includes(s.entity_id) && s.fields.deleted_at == null)
        .sort((a, b) => (fieldString(a, "name") ?? "").localeCompare(fieldString(b, "name") ?? "")),
    [allSites, actor],
  );
  const [site, setSite] = useState("");
  const [location, setLocation] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const siteId = site || sites[0]?.entity_id || "";
  const locations = useMemo(() => {
    const byId = new Map(allLocations.map((l) => [l.entity_id, l]));
    return allLocations
      .filter((l) => l.fields.site_id === siteId && l.fields.deleted_at == null)
      .map((l) => ({ id: l.entity_id, path: pathOf(byId, l.entity_id) }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [allLocations, siteId]);
  const on = reportsEnabled(org.fields.settings);
  if (!canSaveFiles() || sites.length === 0) return null;

  async function print(): Promise<void> {
    setBusy(true);
    setNote(null);
    try {
      const file = await fetchServerFile(posterPath(siteId, location || null), "poster.pdf");
      const how = await saveBlob(file.blob, file.name);
      if (how === "unsupported") setNote(t`This device cannot save files.`);
    } catch (e) {
      setNote(
        isSyncError(e, "reports_disabled")
          ? t`Turn on problem reports without sign-in first.`
          : t`The poster could not be made. Check the connection to the server and try again.`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings__form settings__poster" data-testid="report-poster">
      <h3 className="settings__subtitle">
        <Trans>Problem report poster</Trans>
      </h3>
      <p className="ui-muted settings__note">
        <Trans>
          A page to hang on the floor: a large QR code that opens the report page with the site and
          the location already chosen, and the steps in English and Spanish.
        </Trans>
      </p>
      {sites.length > 1 ? (
        <Field label={t`Site`} htmlFor={ids.site}>
          <Select
            id={ids.site}
            value={siteId}
            onChange={(e) => {
              setSite(e.target.value);
              setLocation("");
            }}
          >
            {sites.map((s) => (
              <option key={s.entity_id} value={s.entity_id}>
                {fieldString(s, "name")}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={t`Location`} htmlFor={ids.location} optional={t`optional`}>
        <Select id={ids.location} value={location} onChange={(e) => setLocation(e.target.value)}>
          <option value="">{t`The whole site`}</option>
          {locations.map((l) => (
            <option key={l.id} value={l.id}>
              {l.path}
            </option>
          ))}
        </Select>
      </Field>
      <div className="settings__form-actions">
        <Button
          disabled={busy || !on}
          onClick={() => void print()}
          data-testid="report-poster-print"
        >
          {busy ? <Trans>Making the poster…</Trans> : <Trans>Print poster…</Trans>}
        </Button>
        {on ? null : (
          <span className="ui-muted">
            <Trans>Turn on problem reports without sign-in first.</Trans>
          </span>
        )}
        {note ? (
          <span className="ui-field__error" role="alert">
            {note}
          </span>
        ) : null}
      </div>
    </div>
  );
}
