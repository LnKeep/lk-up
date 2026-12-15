// `/settings/vendors/:id` (plan 6.1 П2; contracts §84.1): one vendor — its scope, contact person,
// phone and email one tap away, website and note; its assets (each with its warranty badge), its
// parts, and the open work orders on its assets. Managers edit and delete it (soft: the assets and
// parts that carry it keep its name, marked as removed).

import "../../components/warranty.css";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button, Dialog, EmptyState, PageHeader } from "@lkup/ui";
import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { RecordHistoryButton } from "../../components/RecordHistory.tsx";
import { VendorDocuments, VendorPriceList } from "../../components/VendorSections.tsx";
import { WarrantyBadge } from "../../components/WarrantyBlock.tsx";
import { useAssetData } from "../../lib/assets.tsx";
import {
  mailHref,
  mayEditVendor,
  telHref,
  useVendors,
  vendorScopes,
  websiteHref,
} from "../../lib/vendors.ts";
import { safeZone } from "../../lib/wo-form.ts";
import {
  compareWorkOrders,
  isOpenWork,
  statusOf,
  useSiteNames,
  WoStatusBadge,
} from "../../lib/work-orders.tsx";
import { useSync } from "../../sync/context.tsx";
import { fieldString, useActor, useLive } from "../../sync/replica.ts";
import { VendorForm } from "./VendorForm.tsx";

export function VendorPage() {
  const { t } = useLingui();
  const { id = "" } = useParams();
  const sync = useSync();
  const navigate = useNavigate();
  const actor = useActor();
  const vendors = useVendors();
  const vendor = vendors.byId.get(id);
  const assets = useAssetData().assets;
  const parts = useLive("part");
  const orders = useLive("work_order");
  const siteStates = useLive("site");
  const siteNames = useSiteNames();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zones = useMemo(
    () => new Map(siteStates.map((s) => [s.entity_id, safeZone(fieldString(s, "timezone"))])),
    [siteStates],
  );
  const mine = useMemo(() => assets.filter((a) => a.vendor_id === id), [assets, id]);
  const myParts = useMemo(() => parts.filter((p) => p.fields.vendor_id === id), [parts, id]);
  const openWork = useMemo(() => {
    const ids = new Set(mine.map((a) => a.id));
    return orders
      .filter((wo) => ids.has(String(wo.fields.asset_id)) && isOpenWork(statusOf(wo)))
      .sort(compareWorkOrders);
  }, [orders, mine]);

  if (!vendor) {
    return (
      <>
        <PageHeader title={t`Vendor`} />
        <EmptyState
          title={<Trans>Vendor not found</Trans>}
          description={
            <Trans>It may belong to another site, or it has not reached this device yet.</Trans>
          }
        />
      </>
    );
  }

  const scopeName = (siteId: string | null) =>
    siteId === null ? t`Whole organization` : (siteNames.get(siteId) ?? t`Another site`);
  const may = mayEditVendor(actor, vendor) && !vendor.deleted;
  const tel = telHref(vendor.phone);
  const mail = mailHref(vendor.email);
  const web = websiteHref(vendor.website);
  const vendorName = vendor.name;
  const assetCount = mine.length;
  const partCount = myParts.length;

  async function remove(): Promise<void> {
    if (busy || !vendor) return;
    setBusy(true);
    setError(null);
    try {
      await sync.write({ entity: "vendor", entity_id: vendor.id, kind: "delete", payload: {} });
      navigate("/settings/vendors");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title={vendor.deleted ? t`${vendorName} (removed)` : vendorName}
        label={scopeName(vendor.site_id)}
        actions={
          <>
            {may && !editing ? (
              <span className="settings__badges">
                <Button data-testid="vendor-edit" onClick={() => setEditing(true)}>
                  <Trans>Edit</Trans>
                </Button>
                <Button
                  variant="danger"
                  data-testid="vendor-delete"
                  onClick={() => setDeleting(true)}
                >
                  <Trans>Delete</Trans>
                </Button>
              </span>
            ) : null}
            {/* Contracts §117: the record's history, from the server's change log. */}
            <RecordHistoryButton entity="vendor" id={vendor.id} />
          </>
        }
      />
      {editing ? (
        <VendorForm
          vendor={vendor}
          scopes={vendorScopes(actor)}
          vendors={vendors.all}
          scopeName={scopeName}
          onDone={() => setEditing(false)}
        />
      ) : null}
      <dl className="wo__facts" data-testid="vendor-facts">
        <dt>{t`Contact person`}</dt>
        <dd>{vendor.contact ?? "—"}</dd>
        <dt>{t`Phone`}</dt>
        <dd>
          {tel ? (
            <a href={tel} className="ui-btn ui-btn--secondary ui-btn--sm" data-testid="vendor-call">
              {t`Call`} {vendor.phone}
            </a>
          ) : (
            (vendor.phone ?? "—")
          )}
        </dd>
        <dt>{t`Email`}</dt>
        <dd>
          {mail ? (
            <a href={mail} data-testid="vendor-email">
              {vendor.email}
            </a>
          ) : (
            (vendor.email ?? "—")
          )}
        </dd>
        <dt>{t`Website`}</dt>
        <dd>
          {web ? (
            <a href={web} target="_blank" rel="noreferrer noopener">
              {vendor.website}
            </a>
          ) : (
            (vendor.website ?? "—")
          )}
        </dd>
        {vendor.note ? (
          <>
            <dt>{t`Note`}</dt>
            <dd className="wo__fact-text">{vendor.note}</dd>
          </>
        ) : null}
      </dl>

      {/* Contracts §101.6: certificates of insurance and the like, with their expiry. */}
      <VendorDocuments vendor={vendor} />

      <section className="wo__section" aria-labelledby="vendor-assets" data-testid="vendor-assets">
        <h2 id="vendor-assets" className="wo__section-title">
          <Trans>Assets</Trans> <span className="ui-muted ui-mono">{assetCount}</span>
        </h2>
        {mine.length === 0 ? (
          <p className="ui-muted">
            <Trans>No asset names this vendor yet. Pick it on an asset's Edit page.</Trans>
          </p>
        ) : (
          <ul className="vendor-list">
            {mine.map((a) => (
              <li key={a.id}>
                <Link to={`/assets/${a.id}`}>{a.code ? `${a.code} · ${a.name}` : a.name}</Link>{" "}
                <WarrantyBadge until={a.warranty_until} zone={zones.get(a.site_id) ?? "UTC"} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="wo__section" aria-labelledby="vendor-parts" data-testid="vendor-parts">
        <h2 id="vendor-parts" className="wo__section-title">
          <Trans>Parts</Trans> <span className="ui-muted ui-mono">{partCount}</span>
        </h2>
        {myParts.length === 0 ? (
          <p className="ui-muted">
            <Trans>No part names this vendor yet.</Trans>
          </p>
        ) : (
          <ul className="vendor-list">
            {myParts.map((p) => {
              const code = fieldString(p, "code");
              const name = fieldString(p, "name") ?? "";
              return (
                <li key={p.entity_id}>
                  <Link to={`/parts/${p.entity_id}`}>{code ? `${code} · ${name}` : name}</Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Contracts §101.4: the vendor's offers. */}
      <VendorPriceList vendor={vendor} />

      <section className="wo__section" aria-labelledby="vendor-work" data-testid="vendor-work">
        <h2 id="vendor-work" className="wo__section-title">
          <Trans>Open work orders on its assets</Trans>
        </h2>
        {openWork.length === 0 ? (
          <p className="ui-muted">
            <Trans>None.</Trans>
          </p>
        ) : (
          <ul className="vendor-list">
            {openWork.map((wo) => (
              <li key={wo.entity_id}>
                <Link to={`/work-orders/${wo.entity_id}`}>
                  {fieldString(wo, "number") ?? t`Number pending`} · {fieldString(wo, "title")}
                </Link>{" "}
                <WoStatusBadge status={statusOf(wo)} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {deleting ? (
        <Dialog
          title={t`Delete “${vendorName}”?`}
          onClose={() => setDeleting(false)}
          closeLabel={t`Cancel`}
          busy={busy}
          data-testid="vendor-delete-dialog"
          actions={
            <>
              <Button variant="danger" disabled={busy} onClick={() => void remove()}>
                <Trans>Delete</Trans>
              </Button>
              <Button disabled={busy} onClick={() => setDeleting(false)}>
                <Trans>Cancel</Trans>
              </Button>
            </>
          }
        >
          <p>
            <Plural
              value={assetCount}
              _0="No asset names it."
              one="# asset names it."
              other="# assets name it."
            />{" "}
            <Trans>
              Assets and parts keep its name, marked as removed; they can no longer pick it.
            </Trans>
          </p>
          {error ? (
            <p className="ui-field__error" role="alert">
              <Trans>The change could not be saved: {error}</Trans>
            </p>
          ) : null}
        </Dialog>
      ) : null}
    </>
  );
}
