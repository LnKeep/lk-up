// A vendor among a record's facts (plan 6.1 П2; contracts §84.3): the part page's «Vendor» line —
// the name (a link to the vendor's page; «(removed)» for a deleted one) and its phone one tap
// away — and the vendor's name for the Reorder lines. Nothing for a record without a vendor.

import { useLingui } from "@lingui/react/macro";
import { Link } from "react-router";
import { telHref, useVendors } from "../lib/vendors.ts";
import { onlyWithModule } from "./ModuleOnly.tsx";

/** The vendor's name by id, «Name (removed)» for a deleted one, null for none or unknown. */
export function useVendorName(): (vendorId: string | null | undefined) => string | null {
  const { t } = useLingui();
  const vendors = useVendors();
  return (vendorId) => {
    const v = vendorId ? vendors.byId.get(vendorId) : undefined;
    if (!v) return null;
    const vendorName = v.name;
    return v.deleted ? t`${vendorName} (removed)` : vendorName;
  };
}

/** `<dt>Vendor</dt><dd>…</dd>` inside a facts list. */
function VendorFactBody({ vendorId }: { vendorId: string | null | undefined }) {
  const { t } = useLingui();
  const vendors = useVendors();
  const name = useVendorName()(vendorId);
  const vendor = vendorId ? vendors.byId.get(vendorId) : undefined;
  if (!vendor || name === null) return null;
  const tel = telHref(vendor.phone);
  return (
    <>
      <dt>{t`Vendor`}</dt>
      <dd data-testid="vendor-fact">
        <Link to={`/settings/vendors/${vendor.id}`}>{name}</Link>
        {tel ? (
          <>
            {" · "}
            <a href={tel} data-testid="vendor-fact-call">
              {vendor.phone}
            </a>
          </>
        ) : null}
      </dd>
    </>
  );
}

/** Contracts §95.1: only while the vendors module is on. */
export const VendorFact = onlyWithModule("vendors", VendorFactBody);
