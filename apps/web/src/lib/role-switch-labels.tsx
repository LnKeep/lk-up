// Wording of the switches a custom role turns off (contracts §118.2): the labels Settings → Roles
// lists them by and Needs attention names the refusal with. A hook, because the lingui macro binds
// `t` to the component.

import { useLingui } from "@lingui/react/macro";
import type { RoleSwitch } from "@lkup/schema";

export function useSwitchLabels(): Record<RoleSwitch, string> {
  const { t } = useLingui();
  return {
    create_work_orders: t`Create work orders`,
    close_work_orders: t`Close work orders`,
    reopen_work_orders: t`Reopen done and closed work orders`,
    edit_finished_work_orders: t`Edit done and closed work orders`,
    approve_work_orders: t`Approve work orders`,
    delete_records: t`Delete records`,
    triage_requests: t`Accept, decline and merge requests`,
    use_parts: t`Use, return and reserve parts`,
    adjust_stock: t`Receive, adjust, transfer and count stock`,
    edit_parts: t`Edit parts, limits and storerooms`,
    write_purchase_orders: t`Create and edit purchase orders`,
    approve_purchase_orders: t`Approve purchase orders`,
    edit_pm: t`Plan PM: schedules, procedures, templates`,
    edit_assets: t`Edit assets, locations, meters and asset templates`,
    edit_vendors: t`Edit vendors, their prices and documents`,
    see_costs: t`See costs, prices and pay rates`,
  };
}
