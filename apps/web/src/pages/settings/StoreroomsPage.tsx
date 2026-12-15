// `/settings/storerooms` (contracts §100.8), manager and up: the storerooms of the person's sites —
// the default first (the server's, marked «Default»; it stays the default, §100.1), then the
// others by name — with their code, location, the parts in stock and the value (§100.7). A manager
// at a site adds one (name, code unique in the site, an optional location of the site; its id
// sorts below the default's), edits it, and removes it — refused on the device for the default and
// for one that holds stock, with the reason (the authority refuses the same). Each change is one
// `storeroom` op through the sync queue. Contracts §109.6: **Import limits** reads the parts' own
// limits per storeroom from `part-storeroom-limits.csv` (`RoomLimitsImport`).

import { Trans, useLingui } from "@lingui/react/macro";
import { STOREROOM_NAME_MAX } from "@lkup/schema";
import { Button, Dialog, Field, Input, PageHeader, Select, StatusBadge } from "@lkup/ui";
import { type FormEvent, useId, useMemo, useState } from "react";
import {
  formatCost,
  PartsGate,
  type StoreroomRow,
  useCurrency,
  usePartData,
} from "../../lib/parts.tsx";
import {
  mayKeepStorerooms,
  roomCodeTaken,
  roomLabel,
  stockValueLines,
  storeroomCreateWrite,
} from "../../lib/storerooms.ts";
import { useSiteNames } from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive, usePendingKeys } from "../../sync/replica.ts";
import { RoomLimitsImport } from "./RoomLimitsImport.tsx";
import { AdminTable, SyncStateBadge } from "./shared.tsx";

/** The code a new storeroom gets when none is typed: from its name (`Line 2 crib` → `LINE2CRIB`). */
function codeFrom(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "")
    .slice(0, 12);
}

export function StoreroomsPage() {
  return (
    <PartsGate minimum="manager">
      <StoreroomsScreen />
    </PartsGate>
  );
}

type Problem = "name" | "code" | "code_taken";

interface Draft {
  id: string | null;
  site: string;
  name: string;
  code: string;
  location: string;
}

function StoreroomsScreen() {
  const { t, i18n } = useLingui();
  const sync = useSync();
  const actor = useActor();
  const data = usePartData();
  const currency = useCurrency();
  const siteNames = useSiteNames();
  const locations = useLive("location");
  const pending = usePendingKeys();
  const ids = { site: useId(), name: useId(), code: useId(), location: useId() };
  const mySites = useMemo(
    () =>
      [...(actor?.site_ids ?? [])].sort((a, b) =>
        (siteNames.get(a) ?? "").localeCompare(siteNames.get(b) ?? ""),
      ),
    [actor, siteNames],
  );
  // Where a storeroom may be added: a manager there, with the site's default on this device.
  const addSites = mySites.filter(
    (s) => mayKeepStorerooms(actor, s) && data.storeroomBySite.has(s),
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  // Contracts §109.6: the limits file, for a manager of any of the person's sites.
  const [importing, setImporting] = useState(false);
  const mayImport = mySites.some((s) => mayKeepStorerooms(actor, s));
  const [problems, setProblems] = useState<Problem[]>([]);
  const [removing, setRemoving] = useState<StoreroomRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rows = useMemo(() => mySites.flatMap((s) => data.roomsOfSite(s)), [mySites, data]);
  const values = useMemo(
    () => new Map(stockValueLines(data, new Set(mySites)).map((v) => [v.storeroom_id, v])),
    [data, mySites],
  );
  const locationsOf = (site: string) =>
    locations
      .filter((l) => l.fields.site_id === site)
      .map((l) => ({ id: l.entity_id, name: fieldString(l, "name") ?? "" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  const locationName = (id: string | null | undefined) =>
    id
      ? (fieldString(
          locations.find((l) => l.entity_id === id),
          "name",
        ) ?? "—")
      : "—";
  const problemText: Record<Problem, string> = {
    name: t`Give the storeroom a name.`,
    code: t`Give the storeroom a code.`,
    code_taken: t`Another storeroom of this site has this code.`,
  };

  function startAdd(): void {
    const site = addSites[0];
    if (!site) return;
    setDraft({ id: null, site, name: "", code: "", location: "" });
    setProblems([]);
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!draft || busy) return;
    const name = draft.name.trim();
    const code = (draft.code.trim() || codeFrom(name)).slice(0, 64);
    const next: Problem[] = [];
    if (name === "") next.push("name");
    if (code === "") next.push(name === "" ? "name" : "code");
    else if (roomCodeTaken(data.storerooms, draft.site, code, draft.id ?? undefined)) {
      next.push("code_taken");
    }
    setProblems(next);
    if (next.length > 0) return;
    const def = data.storeroomBySite.get(draft.site);
    setBusy(true);
    setError(null);
    try {
      if (draft.id === null) {
        if (!def)
          throw new Error(t`The site's first storeroom comes from the server. Sync and try again.`);
        await sync.write(
          storeroomCreateWrite(def.id, {
            site_id: draft.site,
            name,
            code,
            location_id: draft.location || null,
          }),
        );
      } else {
        await sync.write({
          entity: "storeroom",
          entity_id: draft.id,
          kind: "update",
          payload: { name, code, location_id: draft.location || null },
        });
      }
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(room: StoreroomRow): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "storeroom", entity_id: room.id, kind: "delete", payload: {} });
      setRemoving(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** Why a storeroom cannot be removed, or null when it can. */
  function removeBlock(room: StoreroomRow): string | null {
    if (data.storeroomBySite.get(room.site_id)?.id === room.id) {
      return t`The default storeroom stays: old phones and the server use it.`;
    }
    const held = values.get(room.id)?.parts_in_stock ?? 0;
    for (const [, rooms] of data.stock) {
      const qty = rooms.get(room.id) ?? 0;
      if (qty !== 0) {
        return held > 0
          ? t`It holds stock of ${held} parts. Transfer it out first.`
          : t`Its stock is not zero. Correct or transfer it first.`;
      }
    }
    return null;
  }

  const money = (v: number) => formatCost(v, i18n.locale, currency);
  const removingName = removing ? roomLabel(removing) : "";
  const removingBlock = removing ? removeBlock(removing) : null;
  return (
    <div data-testid="storerooms-page">
      <PageHeader
        title={t`Storerooms`}
        description={t`Where parts are kept at each site; the default one takes what is not placed elsewhere.`}
      />
      {importing ? (
        <RoomLimitsImport
          siteName={(id) => (id ? (siteNames.get(id) ?? id) : "—")}
          onDone={() => setImporting(false)}
        />
      ) : null}
      <section className="wo__section categories" aria-labelledby="rooms-title">
        <h2 id="rooms-title" className="wo__section-title">
          <Trans>Storerooms of your sites</Trans>
        </h2>
        {draft ? (
          <form
            className="part__sheet"
            onSubmit={(e) => void save(e)}
            noValidate
            aria-label={draft.id ? t`Edit storeroom` : t`New storeroom`}
            data-testid="storeroom-form"
          >
            <div className="part__fields">
              {draft.id === null && addSites.length > 1 ? (
                <Field label={t`Site`} htmlFor={ids.site}>
                  <Select
                    id={ids.site}
                    value={draft.site}
                    disabled={busy}
                    data-testid="storeroom-site"
                    onChange={(e) => setDraft({ ...draft, site: e.target.value, location: "" })}
                  >
                    {addSites.map((s) => (
                      <option key={s} value={s}>
                        {siteNames.get(s) ?? s}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <Field
                label={t`Name`}
                htmlFor={ids.name}
                error={problems.includes("name") ? problemText.name : undefined}
              >
                <Input
                  id={ids.name}
                  value={draft.name}
                  maxLength={STOREROOM_NAME_MAX}
                  disabled={busy}
                  invalid={problems.includes("name")}
                  placeholder={t`e.g. Line 2 crib`}
                  data-testid="storeroom-name"
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </Field>
              <Field
                label={t`Code`}
                htmlFor={ids.code}
                optional={draft.id === null ? t`optional` : undefined}
                error={
                  problems.includes("code_taken")
                    ? problemText.code_taken
                    : problems.includes("code")
                      ? problemText.code
                      : undefined
                }
              >
                <Input
                  id={ids.code}
                  value={draft.code}
                  maxLength={64}
                  className="ui-mono"
                  disabled={busy}
                  invalid={problems.includes("code") || problems.includes("code_taken")}
                  placeholder={draft.name ? codeFrom(draft.name) : "L2"}
                  data-testid="storeroom-code"
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                />
              </Field>
              <Field label={t`Location`} htmlFor={ids.location} optional={t`optional`}>
                <Select
                  id={ids.location}
                  value={draft.location}
                  disabled={busy}
                  data-testid="storeroom-location"
                  onChange={(e) => setDraft({ ...draft, location: e.target.value })}
                >
                  <option value="">{t`Not said`}</option>
                  {locationsOf(draft.site).map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <div className="wo__buttons">
              <Button type="submit" variant="primary" disabled={busy} data-testid="storeroom-save">
                {draft.id ? <Trans>Save</Trans> : <Trans>Add storeroom</Trans>}
              </Button>
              <Button disabled={busy} onClick={() => setDraft(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </div>
          </form>
        ) : addSites.length > 0 ? (
          <div className="part__buttons">
            <Button variant="primary" onClick={startAdd} data-testid="storeroom-add">
              <Trans>Add storeroom</Trans>
            </Button>
            {mayImport && !importing ? (
              <Button onClick={() => setImporting(true)} data-testid="storerooms-import-limits">
                <Trans>Import limits</Trans>
              </Button>
            ) : null}
          </div>
        ) : mySites.some((s) => mayKeepStorerooms(actor, s)) ? (
          <p className="ui-muted part__note">
            <Trans>The site's first storeroom comes from the server. Sync and try again.</Trans>
          </p>
        ) : null}
        <AdminTable
          caption={t`Storerooms`}
          empty={t`No storeroom on this device yet.`}
          rows={rows}
          rowKey={(r) => r.id}
          columns={[
            {
              key: "name",
              header: t`Storeroom`,
              render: (r) => (
                <span className="categories__label" data-testid="storeroom-row" data-room={r.id}>
                  {r.name}
                  {data.storeroomBySite.get(r.site_id)?.id === r.id ? (
                    <StatusBadge data-testid="storeroom-default">
                      {t({ message: "Default", context: "storeroom" })}
                    </StatusBadge>
                  ) : null}
                  {pending.has(`storeroom/${r.id}`) ? <SyncStateBadge pending /> : null}
                </span>
              ),
            },
            {
              key: "code",
              header: t`Code`,
              render: (r) => <span className="ui-mono">{r.code}</span>,
            },
            {
              key: "site",
              header: t`Site`,
              render: (r) => siteNames.get(r.site_id) ?? "—",
            },
            { key: "location", header: t`Location`, render: (r) => locationName(r.location_id) },
            {
              key: "parts",
              header: t`Parts in stock`,
              align: "end",
              render: (r) => (
                <span className="ui-mono">{values.get(r.id)?.parts_in_stock ?? 0}</span>
              ),
            },
            {
              key: "value",
              header: t`Value`,
              align: "end",
              phone: "end",
              render: (r) => (
                <span className="ui-mono" data-testid="storeroom-value">
                  {money(values.get(r.id)?.value ?? 0)}
                </span>
              ),
            },
            {
              key: "actions",
              header: t`Actions`,
              actions: true,
              render: (r) =>
                !mayKeepStorerooms(actor, r.site_id) || draft ? null : (
                  <span className="settings__badges">
                    <Button
                      size="sm"
                      disabled={busy}
                      data-testid="storeroom-edit"
                      onClick={() => {
                        setDraft({
                          id: r.id,
                          site: r.site_id,
                          name: r.name,
                          code: r.code,
                          location: r.location_id ?? "",
                        });
                        setProblems([]);
                      }}
                    >
                      <Trans>Edit</Trans>
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={busy}
                      data-testid="storeroom-remove"
                      onClick={() => setRemoving(r)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  </span>
                ),
            },
          ]}
        />
        {error ? (
          <p className="wo__error" role="alert">
            <Trans>The change could not be saved: {error}</Trans>
          </p>
        ) : null}
      </section>
      {removing ? (
        <Dialog
          title={t`Remove “${removingName}”?`}
          onClose={() => setRemoving(null)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="storeroom-remove-dialog"
          actions={
            <>
              {removingBlock === null ? (
                <Button variant="danger" disabled={busy} onClick={() => void remove(removing)}>
                  <Trans>Remove</Trans>
                </Button>
              ) : null}
              <Button disabled={busy} onClick={() => setRemoving(null)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p data-testid="storeroom-remove-why">
            {removingBlock ?? <Trans>It holds no stock. Its movements stay in the history.</Trans>}
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}
