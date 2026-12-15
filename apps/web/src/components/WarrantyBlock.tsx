// The warranty and the vendor of an asset (plan 6.1 П2; contracts §84.2): a badge «Under warranty
// until 12 Mar 2027» (amber in its last 30 days) or «Warranty ended …» for 90 days after, the
// vendor's name with its phone and email one tap away, and the service contract. Shown on the
// asset page and on every work order card of the asset. Nothing at all when the asset records no
// warranty, vendor or contract (old phones write none of them).

import "./warranty.css";
import { useLingui } from "@lingui/react/macro";
import { StatusBadge } from "@lkup/ui";
import { Link } from "react-router";
import { useModuleEnabled } from "../lib/modules.ts";
import { mailHref, telHref, useVendors, warrantyState } from "../lib/vendors.ts";
import { safeZone } from "../lib/wo-form.ts";
import { fieldString, useRecord } from "../sync/replica.ts";
import { useVendorName } from "./VendorFact.tsx";

/** «12 Mar 2027» in the reader's language, on the site's calendar. */
function useWarrantyDate(zone: string): (ms: number) => string {
  const { i18n } = useLingui();
  return (ms) =>
    new Intl.DateTimeFormat(i18n.locale, { dateStyle: "medium", timeZone: zone }).format(ms);
}

/** The badge alone: nothing for no warranty (or one that ended more than 90 days ago). */
export function WarrantyBadge({
  until,
  zone,
  now = Date.now(),
}: {
  until: number | null | undefined;
  zone: string;
  now?: number;
}) {
  const { t } = useLingui();
  const format = useWarrantyDate(zone);
  const state = warrantyState(until, now);
  if (state.kind === "none") return null;
  const date = format(state.until);
  return state.kind === "active" ? (
    <StatusBadge tone={state.endingSoon ? "warn" : "run"} data-testid="warranty-badge">
      {t`Under warranty until ${date}`}
    </StatusBadge>
  ) : (
    <StatusBadge tone="neutral" data-testid="warranty-badge">
      {t`Warranty ended ${date}`}
    </StatusBadge>
  );
}

/**
 * The asset's warranty line: the badge, the vendor (a link to its page for those who read
 * vendors) with Call and Email, and the service contract.
 */
export function AssetWarranty({ assetId }: { assetId: string | null | undefined }) {
  const { t } = useLingui();
  const asset = useRecord("asset", assetId ?? undefined);
  const site = useRecord("site", fieldString(asset, "site_id") ?? undefined);
  const vendors = useVendors();
  const vendorNameOf = useVendorName();
  const vendorsOn = useModuleEnabled("vendors");
  if (!asset) return null;
  const zone = safeZone(fieldString(site, "timezone"));
  const until =
    typeof asset.fields.warranty_until === "number" ? asset.fields.warranty_until : null;
  const vendorId = fieldString(asset, "vendor_id");
  // Contracts §95.1: the vendor line only while Vendors are on.
  const vendor = vendorId && vendorsOn ? vendors.byId.get(vendorId) : undefined;
  const contract = fieldString(asset, "service_contract");
  const state = warrantyState(until, Date.now());
  if (state.kind === "none" && !vendor && !contract) return null;
  const tel = telHref(vendor?.phone ?? null);
  const mail = mailHref(vendor?.email ?? null);
  const vendorName = vendorNameOf(vendorId);
  return (
    <div className="warranty" data-testid="asset-warranty">
      <WarrantyBadge until={until} zone={zone} />
      {vendor ? (
        <span className="warranty__vendor">
          <span className="ui-muted">{t`Vendor:`}</span>{" "}
          <Link to={`/settings/vendors/${vendor.id}`} data-testid="warranty-vendor">
            {vendorName}
          </Link>
          {tel ? (
            <a className="ui-btn ui-btn--secondary ui-btn--sm" href={tel} data-testid="vendor-call">
              {t`Call`} {vendor.phone}
            </a>
          ) : null}
          {mail ? (
            <a
              className="ui-btn ui-btn--secondary ui-btn--sm"
              href={mail}
              data-testid="vendor-email"
            >
              {t`Email`}
            </a>
          ) : null}
        </span>
      ) : null}
      {contract ? (
        <span className="warranty__contract" data-testid="service-contract">
          <span className="ui-muted">{t`Service contract:`}</span> {contract}
        </span>
      ) : null}
    </div>
  );
}
